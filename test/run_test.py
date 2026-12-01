"""End-to-end test of the add-on in a throwaway Thunderbird profile, driven over Marionette.

Usage: python run_test.py <addon_dir> <work_dir>
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from email.message import EmailMessage

TB = r"C:\Program Files\Mozilla Thunderbird\thunderbird.exe"
PORT = 28281
ADDON_ID = "paste-files-as-attachments@ce-data.de"


PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c6360f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082")


class Marionette:
    def __init__(self, port):
        deadline = time.time() + 90
        while True:
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(1)
        self.sock.settimeout(180)
        self.buf = b""
        self.msg_id = 0
        print("hello:", self._recv())

    def _recv(self):
        while b":" not in self.buf:
            self.buf += self.sock.recv(65536)
        length, _, rest = self.buf.partition(b":")
        length = int(length)
        while len(rest) < length:
            rest += self.sock.recv(65536)
        self.buf = rest[length:]
        return json.loads(rest[:length].decode("utf-8"))

    def cmd(self, name, params=None):
        self.msg_id += 1
        payload = json.dumps([0, self.msg_id, name, params or {}]).encode("utf-8")
        self.sock.sendall(str(len(payload)).encode() + b":" + payload)
        while True:
            msg = self._recv()
            if msg[0] == 1 and msg[1] == self.msg_id:
                if msg[2]:
                    raise RuntimeError(f"{name}: {msg[2]}")
                return msg[3]

    def run(self, script, args=None):
        res = self.cmd("WebDriver:ExecuteAsyncScript", {
            "script": script, "args": args or [], "newSandbox": True, "scriptTimeout": 120000})
        return res.get("value") if isinstance(res, dict) else res


def ps(command):
    return subprocess.run(["powershell", "-NoProfile", "-Command", command],
                          capture_output=True, text=True, encoding="utf-8", errors="replace").stdout.strip()


def file_drop_list():
    out = ps("foreach ($l in @(Get-Clipboard -Format FileDropList)) { foreach ($f in $l) { [string]::Concat($f.FullName, '|', $f.Length) } }")
    return out.splitlines()


def shell_paste(target):
    """Invoke the shell's own Paste verb on a folder, the same code path as Ctrl+V in Explorer."""
    ps("$f = (New-Object -ComObject Shell.Application).Namespace('" + target + "').Self; $f.InvokeVerb('paste'); Start-Sleep -Seconds 4")
    time.sleep(3)
    return sorted(f"{n}|{os.path.getsize(os.path.join(target, n))}" for n in os.listdir(target))


def zip_entries(archives_dir):
    """Entries of the newest archive created for a pasted folder."""
    found = []
    for root, _, files in os.walk(archives_dir):
        found += [os.path.join(root, f) for f in files if f.endswith(".zip")]
    if not found:
        return []
    newest = max(found, key=os.path.getmtime)
    with zipfile.ZipFile(newest) as zf:
        return [os.path.basename(newest)] + [f"{i.filename}|{i.file_size}" for i in zf.infolist()]


def build_profile(work):
    prof = os.path.join(work, "profile")
    shutil.rmtree(prof, ignore_errors=True)
    local = os.path.join(prof, "Mail", "Local Folders")
    os.makedirs(local)
    prefs = {
        "marionette.port": PORT,
        "mail.accountmanager.accounts": "account1",
        "mail.accountmanager.defaultaccount": "account1",
        "mail.accountmanager.localfoldersserver": "server1",
        "mail.account.account1.server": "server1",
        "mail.account.account1.identities": "id1",
        "mail.account.lastKey": 1,
        "mail.server.server1.type": "none",
        "mail.server.server1.hostname": "Local Folders",
        "mail.server.server1.userName": "nobody",
        "mail.server.server1.name": "Local Folders",
        "mail.server.server1.directory-rel": "[ProfD]Mail/Local Folders",
        "mail.identity.id1.fullName": "ZZ Entropy Test",
        "mail.identity.id1.useremail": "test@example.invalid",
        "mail.identity.id1.compose_html": True,
        "mail.provider.suppress_dialog_on_startup": True,
        "mail.shell.checkDefaultClient": False,
        "mailnews.start_page.enabled": False,
        "mail.rights.version": 1,
        "app.update.enabled": False,
        "app.update.auto": False,
        "datareporting.policy.dataSubmissionPolicyBypassNotification": True,
        "datareporting.healthreport.uploadEnabled": False,
        "toolkit.telemetry.enabled": False,
        "mail.spellcheck.inline": False,
        "browser.shell.checkDefaultBrowser": False,
        "calendar.integration.notify": False,
    }
    with open(os.path.join(prof, "user.js"), "w", encoding="utf-8") as fh:
        for key, value in prefs.items():
            fh.write(f"user_pref({json.dumps(key)}, {json.dumps(value)});\n")

    msg = EmailMessage()
    msg["From"] = "Sender <sender@example.invalid>"
    msg["To"] = "test@example.invalid"
    msg["Subject"] = "ZZ Entropy Test mail with attachments"
    msg["Date"] = "Tue, 01 Dec 2026 10:00:00 +0100"
    msg["Message-ID"] = "<zz-entropy-test-1@example.invalid>"
    msg.set_content("Body text.")
    for name in ("mail-one.txt", "mail-two.txt", "mail-three.pdf"):
        msg.add_attachment(f"content of {name}".encode(), maintype="application",
                           subtype="octet-stream", filename=name)
    msg2 = EmailMessage()
    msg2["From"] = "Sender <sender@example.invalid>"
    msg2["To"] = "test@example.invalid"
    msg2["Subject"] = "ZZ Entropy Test mail with one image"
    msg2["Date"] = "Tue, 01 Dec 2026 11:00:00 +0100"
    msg2["Message-ID"] = "<zz-entropy-test-2@example.invalid>"
    msg2.set_content("Body text.")
    msg2.add_attachment(PNG, maintype="image", subtype="png", filename="mail: image?.png")
    with open(os.path.join(local, "Inbox"), "wb") as fh:
        for m in (msg, msg2):
            fh.write(b"From - Tue Dec 01 10:00:00 2026\r\n")
            fh.write(m.as_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
            fh.write(b"\r\n")
    return prof


def build_xpi(addon_dir, work):
    xpi = os.path.join(work, "addon.xpi")
    with zipfile.ZipFile(xpi, "w", zipfile.ZIP_DEFLATED) as zf:
        for root, dirs, files in os.walk(addon_dir):
            dirs[:] = [d for d in dirs if d not in (".git", "dist", "test")]
            for f in files:
                full = os.path.join(root, f)
                zf.write(full, os.path.relpath(full, addon_dir).replace(os.sep, "/"))
    return xpi


OPEN_COMPOSE_AND_PASTE = r"""
const [resolve] = arguments;
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const params = Cc["@mozilla.org/messengercompose/composeparams;1"].createInstance(Ci.nsIMsgComposeParams);
  params.type = Ci.nsIMsgCompType.New;
  params.format = Ci.nsIMsgCompFormat.HTML;
  params.composeFields = Cc["@mozilla.org/messengercompose/composefields;1"].createInstance(Ci.nsIMsgCompFields);
  const before = new Set([...Services.wm.getEnumerator("msgcompose")]);
  params.identity = MailServices.accounts.allIdentities[0] || null;
  MailServices.compose.OpenComposeWindowWithParams(null, params);
  let win;
  for (let i = 0; i < 200 && !win; i++) {
    await sleep(100);
    win = [...Services.wm.getEnumerator("msgcompose")].find(w => !before.has(w) && w.gMsgCompose && w.gMsgCompose.editor);
  }
  if (!win) {
    const all = [...Services.wm.getEnumerator(null)].map(w => w.document.documentElement.getAttribute("windowtype") + "|" + w.location.href + "|gMsgCompose=" + !!w.gMsgCompose);
    resolve({ error: "no compose window", identities: MailServices.accounts.allIdentities.length, all });
    return;
  }
  await sleep(3000);  // let the add-on inject its compose script
  win.focus();
  const editor = win.document.getElementById("messageEditor");
  editor.focus();
  editor.contentWindow.focus();
  win.goDoCommand("cmd_paste");
  const bucket = win.document.getElementById("attachmentBucket");
  let last = -1, stable = 0;
  for (let i = 0; i < 100 && stable < 10; i++) {
    await sleep(200);
    if (bucket.itemCount == last) { stable++; } else { stable = 0; last = bucket.itemCount; }
  }
  const names = [...bucket.itemChildren].map(item => item.attachment.name + ":" + item.attachment.size);
  const body = editor.contentDocument.body.textContent;
  win.gMsgCompose.bodyModified = false;
  win.gContentChanged = false;
  win.close();
  resolve({ names, body });
})().catch(e => resolve({ error: String(e) + "\n" + e.stack }));
"""

OPEN_COMPOSE_AND_DROP = r"""
const [paths, onEditor, resolve] = arguments;
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const params = Cc["@mozilla.org/messengercompose/composeparams;1"].createInstance(Ci.nsIMsgComposeParams);
  params.type = Ci.nsIMsgCompType.New;
  params.format = Ci.nsIMsgCompFormat.HTML;
  params.composeFields = Cc["@mozilla.org/messengercompose/composefields;1"].createInstance(Ci.nsIMsgCompFields);
  const before = new Set([...Services.wm.getEnumerator("msgcompose")]);
  params.identity = MailServices.accounts.allIdentities[0] || null;
  MailServices.compose.OpenComposeWindowWithParams(null, params);
  let win;
  for (let i = 0; i < 200 && !win; i++) {
    await sleep(100);
    win = [...Services.wm.getEnumerator("msgcompose")].find(w => !before.has(w) && w.gMsgCompose && w.gMsgCompose.editor);
  }
  if (!win) { resolve({ error: "no compose window" }); return; }
  await sleep(3000);
  win.focus();
  const editor = win.document.getElementById("messageEditor");
  const target = onEditor ? editor.contentDocument.body : win.document.getElementById("messageArea");
  const view = onEditor ? editor.contentWindow : win;
  const files = paths.map(path => {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(path);
    return file;
  });
  const dt = new win.DataTransfer();
  dt.mozSetDataAt("application/x-moz-file", files[0], 0);
  // A script-created data transfer takes one item only, so several items are
  // presented through a stand-in with the members used by the drop handlers.
  const multi = {
    mozItemCount: files.length,
    mozTypesAt() { const t = ["application/x-moz-file"]; t.contains = v => t.includes(v); return t; },
    mozGetDataAt(flavor, i) { return flavor == "application/x-moz-file" ? files[i] : null; },
    types: ["application/x-moz-file", "Files"],
    files: [],
    dropEffect: "none",
  };
  const statusTexts = [];
  const statusNode = win.document.getElementById("statusText");
  new win.MutationObserver(() => {
    const meter = win.document.getElementById("compose-progressmeter");
    statusTexts.push(statusNode.textContent + (meter.hidden ? "" : " [progress]"));
  }).observe(statusNode, { childList: true, characterData: true, subtree: true });
  const dragService = Cc["@mozilla.org/widget/dragservice;1"].getService(Ci.nsIDragService);
  dragService.startDragSessionForTests(win, Ci.nsIDragService.DRAGDROP_ACTION_COPY);
  const fire = type => {
    const event = new view.DragEvent(type, { bubbles: true, cancelable: true, composed: true, view, dataTransfer: dt });
    if (files.length > 1) { Object.defineProperty(event, "dataTransfer", { get: () => multi }); }
    return !target.dispatchEvent(event);
  };
  const accepted = { dragenter: fire("dragenter"), dragover: fire("dragover") };
  await sleep(300);
  // A drop is only delivered if the dragover has been accepted.
  if (accepted.dragover) { fire("drop"); }
  try { dragService.getCurrentSession(win).endDragSession(true); } catch (ex) { accepted.endError = String(ex); }
  const bucket = win.document.getElementById("attachmentBucket");
  let last = -1, stable = 0;
  for (let i = 0; i < 100 && stable < 10; i++) {
    await sleep(200);
    if (bucket.itemCount == last) { stable++; } else { stable = 0; last = bucket.itemCount; }
  }
  const names = [...bucket.itemChildren].map(item => item.attachment.name + ":" + item.attachment.size);
  const body = editor.contentDocument.body.textContent;
  const overlay = win.document.getElementById("dropAttachmentOverlay").className;
  win.gMsgCompose.bodyModified = false;
  win.gContentChanged = false;
  win.close();
  resolve({ accepted, names, body, overlay, statusTexts });
})().catch(e => resolve({ error: String(e) + "\n" + e.stack }));
"""

SHOW_MESSAGE_AND_COPY = r"""
const [subject, resolve] = arguments;
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const win = Services.wm.getMostRecentWindow("mail:3pane");
  const tabmail = win.document.getElementById("tabmail");
  const about3Pane = tabmail.currentAbout3Pane;
  const inbox = MailServices.accounts.localFoldersServer.rootFolder.getChildNamed("Inbox");
  about3Pane.displayFolder(inbox.URI);
  for (let i = 0; i < 100 && !(about3Pane.gDBView && about3Pane.gDBView.rowCount > 0); i++) { await sleep(100); }
  if (!about3Pane.gDBView || !about3Pane.gDBView.rowCount) { resolve({ error: "inbox empty" }); return; }
  let row = -1;
  for (let i = 0; i < about3Pane.gDBView.rowCount; i++) {
    if (about3Pane.gDBView.getMsgHdrAt(i).mime2DecodedSubject == subject) { row = i; }
  }
  if (row < 0) { resolve({ error: "message not found: " + subject }); return; }
  about3Pane.threadTree.selectedIndex = row;
  const msgBrowser = about3Pane.messageBrowser.contentWindow;
  for (let i = 0; i < 100 && !(msgBrowser.gMessage && msgBrowser.gMessage.mime2DecodedSubject == subject); i++) { await sleep(100); }
  await sleep(2000);
  const keysets = [...win.document.querySelectorAll("keyset")].filter(k => k.id.startsWith("ext-keyset-id-"));
  const keys = keysets.flatMap(k => [...k.children]);
  const info = keys.map(k => k.id + " mod=" + k.getAttribute("modifiers") + " key=" + k.getAttribute("key"));
  if (!keys.length) { resolve({ error: "no extension key element", info }); return; }
  win.focus();
  keys[0].doCommand();
  await sleep(4000);
  resolve({ info, subject: msgBrowser.gMessage ? msgBrowser.gMessage.mime2DecodedSubject : null });
})().catch(e => resolve({ error: String(e) + "\n" + e.stack }));
"""

MENU_COPY = r"""
const [subject, onlyFirst, resolve] = arguments;
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const win = Services.wm.getMostRecentWindow("mail:3pane");
  const about3Pane = win.document.getElementById("tabmail").currentAbout3Pane;
  let row = -1;
  for (let i = 0; i < about3Pane.gDBView.rowCount; i++) {
    if (about3Pane.gDBView.getMsgHdrAt(i).mime2DecodedSubject == subject) { row = i; }
  }
  about3Pane.threadTree.selectedIndex = row;
  const msgWin = about3Pane.messageBrowser.contentWindow;
  for (let i = 0; i < 100 && !(msgWin.gMessage && msgWin.gMessage.mime2DecodedSubject == subject); i++) { await sleep(100); }
  await sleep(2000);
  const doc = msgWin.document;
  msgWin.toggleAttachmentList(true);
  await sleep(500);
  const list = doc.getElementById("attachmentList");
  let popup, anchor;
  if (onlyFirst) {
    list.selectedIndex = 0;
    anchor = list.getItemAtIndex(0);
    popup = doc.getElementById("attachmentItemContext");
  } else {
    anchor = doc.getElementById("attachmentView");
    popup = doc.getElementById("attachmentListContext");
  }
  const shown = new Promise(r => popup.addEventListener("popupshown", r, { once: true }));
  // A real context menu event, so the popup gets its trigger node.
  const rect = anchor.getBoundingClientRect();
  if (onlyFirst) {
    anchor.dispatchEvent(new msgWin.MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, view: msgWin, button: 2,
      clientX: rect.left + 5, clientY: rect.top + 5,
      screenX: msgWin.mozInnerScreenX + rect.left + 5, screenY: msgWin.mozInnerScreenY + rect.top + 5,
    }));
  } else {
    popup.openPopup(anchor, "after_start", 0, 0, true);
  }
  await Promise.race([shown, sleep(5000)]);
  await sleep(500);
  const stateBefore = popup.state;
  const labels = [...popup.children].map(c => c.getAttribute("label") || c.localName);
  const item = [...popup.querySelectorAll("menuitem")].find(c => /Copy attachments|Anh.nge kopieren/.test(c.getAttribute("label") || ""));
  if (!item) { popup.hidePopup(); resolve({ error: "menu item not found", state: stateBefore, labels }); return; }
  popup.activateItem(item);
  await sleep(4000);
  resolve({ state: stateBefore, labels: labels.filter(l => l != "menuseparator") });
})().catch(e => resolve({ error: String(e) + "\n" + e.stack }));
"""

KEY_COPY = r"""
const [subject, selectAll, resolve] = arguments;
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const win = Services.wm.getMostRecentWindow("mail:3pane");
  const about3Pane = win.document.getElementById("tabmail").currentAbout3Pane;
  let row = -1;
  for (let i = 0; i < about3Pane.gDBView.rowCount; i++) {
    if (about3Pane.gDBView.getMsgHdrAt(i).mime2DecodedSubject == subject) { row = i; }
  }
  about3Pane.threadTree.selectedIndex = row;
  const msgWin = about3Pane.messageBrowser.contentWindow;
  for (let i = 0; i < 100 && !(msgWin.gMessage && msgWin.gMessage.mime2DecodedSubject == subject); i++) { await sleep(100); }
  await sleep(2000);
  msgWin.toggleAttachmentList(true);
  await sleep(500);
  const list = msgWin.document.getElementById("attachmentList");
  list.focus();
  if (selectAll) { list.selectAll(); } else { list.selectedIndex = 1; }
  const target = list.selectedItems[0];
  const event = new msgWin.KeyboardEvent("keydown", {
    key: "c", code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true, composed: true, view: msgWin,
  });
  const handled = !target.dispatchEvent(event);
  await sleep(4000);
  resolve({ handled, selected: list.selectedItems.length });
})().catch(e => resolve({ error: String(e) + "\n" + e.stack }));
"""

CONSOLE_ERRORS = r"""
const [resolve] = arguments;
const msgs = Services.console.getMessageArray()
  .map(m => String(m.message || m))
  .filter(t => /paste-files|ClipboardFiles|moz-extension|background\.js|implementation\.js/i.test(t));
let api = [];
try {
  const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
  api = storage.getEvents().filter(e => e.level == "error" || e.level == "warn")
    .map(e => e.level + " " + e.filename + ":" + e.lineNumber + " " + e.arguments.map(a => { try { return String(a && a.message ? a.message + " @" + a.fileName + ":" + a.lineNumber : a); } catch (ex) { return "?"; } }).join(" | "))
    .filter(t => /moz-extension|ClipboardFiles|implementation/.test(t));
} catch (ex) { api = ["storage error " + ex]; }
resolve({ msgs: msgs.slice(-20), api: api.slice(-20) });
"""


def main():
    addon_dir, work = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
    os.makedirs(work, exist_ok=True)
    prof = build_profile(work)
    xpi = build_xpi(addon_dir, work)

    files_dir = os.path.join(work, "clipfiles")
    shutil.rmtree(files_dir, ignore_errors=True)
    os.makedirs(os.path.join(files_dir, "a folder", "sub folder"))
    os.makedirs(os.path.join(files_dir, "empty folder"))
    with open(os.path.join(files_dir, "a folder", "inner one.txt"), "wb") as fh:
        fh.write(b"inner one")
    with open(os.path.join(files_dir, "a folder", "sub folder", "inner two äöü.txt"), "wb") as fh:
        fh.write(b"inner two")
    clip_files = []
    for name in ("file one.txt", "zweite Datei äöü.pdf", "third.docx", "picture.png"):
        path = os.path.join(files_dir, name)
        with open(path, "wb") as fh:
            fh.write(b"x" * (100 + len(clip_files)))
        clip_files.append(path)

    saved_clip = ps("Get-Clipboard -Raw")
    proc = subprocess.Popen([TB, "-no-remote", "-profile", prof, "-marionette", "-remote-allow-system-access"])
    results = {}
    try:
        m = Marionette(PORT)
        m.cmd("WebDriver:NewSession", {})
        m.cmd("Marionette:SetContext", {"value": "chrome"})
        time.sleep(5)
        print("install:", m.cmd("Addon:Install", {"path": xpi, "temporary": True}))
        time.sleep(3)

        # Test 1: several files (plus a folder) copied in Explorer.
        paths = ",".join("'" + p.replace("'", "''") + "'" for p in clip_files + [os.path.join(files_dir, "a folder")])
        ps(f"Set-Clipboard -LiteralPath {paths}")
        results["multi_file_paste"] = m.run(OPEN_COMPOSE_AND_PASTE)

        # Test 1b: a folder alone is attached as a zip archive, an empty folder is ignored.
        ps("Set-Clipboard -LiteralPath '" + os.path.join(files_dir, "a folder") + "'")
        results["folder_paste"] = m.run(OPEN_COMPOSE_AND_PASTE)
        results["folder_zip_entries"] = zip_entries(os.path.join(tempfile.gettempdir(), "paste-files-as-attachments", "archives"))
        ps("Set-Clipboard -LiteralPath '" + os.path.join(files_dir, "empty folder") + "'")
        results["empty_folder_paste"] = m.run(OPEN_COMPOSE_AND_PASTE)

        # Test 1c: drag and drop of folders (and files) onto the compose window.
        folder = os.path.join(files_dir, "a folder")
        results["drop_folder"] = m.run(OPEN_COMPOSE_AND_DROP, [[folder], False])
        results["drop_folder_zip_entries"] = zip_entries(os.path.join(tempfile.gettempdir(), "paste-files-as-attachments", "archives"))
        results["drop_folder_on_editor"] = m.run(OPEN_COMPOSE_AND_DROP, [[folder], True])
        results["drop_files_and_folder"] = m.run(OPEN_COMPOSE_AND_DROP, [clip_files[:2] + [folder], False])
        results["drop_empty_folder"] = m.run(OPEN_COMPOSE_AND_DROP, [[os.path.join(files_dir, "empty folder")], False])
        results["drop_files_only"] = m.run(OPEN_COMPOSE_AND_DROP, [clip_files[:2], False])

        # Test 2: a single file.
        ps("Set-Clipboard -LiteralPath '" + clip_files[0] + "'")
        results["single_file_paste"] = m.run(OPEN_COMPOSE_AND_PASTE)

        # Test 3: copy attachments of a displayed message, paste into a new message.
        results["copy_from_message"] = m.run(SHOW_MESSAGE_AND_COPY, ["ZZ Entropy Test mail with attachments"])
        results["clipboard_text_after_copy"] = ps("Get-Clipboard -Raw")
        results["clipboard_files_after_copy"] = file_drop_list()
        results["paste_copied_attachments"] = m.run(OPEN_COMPOSE_AND_PASTE)

        # Test 3b: paste the copied attachments into a folder with the Windows shell (as Explorer does).
        target = os.path.join(work, "explorer-target")
        shutil.rmtree(target, ignore_errors=True)
        os.makedirs(target)
        results["shell_paste"] = shell_paste(target)

        # Test 3c: a single copied image attachment is attached without the attach/embed question.
        results["copy_single_image"] = m.run(SHOW_MESSAGE_AND_COPY, ["ZZ Entropy Test mail with one image"])
        results["clipboard_files_single_image"] = file_drop_list()
        results["paste_single_image"] = m.run(OPEN_COMPOSE_AND_PASTE)

        # Test 3d: copy through the context menu, one attachment and all attachments.
        ps("Set-Clipboard -Value 'ZZ before menu copy'")
        results["menu_copy_one"] = m.run(MENU_COPY, ["ZZ Entropy Test mail with attachments", True])
        results["clipboard_files_menu_one"] = file_drop_list()
        ps("Set-Clipboard -Value 'ZZ before menu copy'")
        results["menu_copy_all"] = m.run(MENU_COPY, ["ZZ Entropy Test mail with attachments", False])
        results["clipboard_files_menu_all"] = file_drop_list()

        # Test 3e: Ctrl+C in the attachment list copies the selected attachments.
        ps("Set-Clipboard -Value 'ZZ before key copy'")
        results["key_copy_one"] = m.run(KEY_COPY, ["ZZ Entropy Test mail with attachments", False])
        results["clipboard_files_key_one"] = file_drop_list()
        ps("Set-Clipboard -Value 'ZZ before key copy'")
        results["key_copy_all"] = m.run(KEY_COPY, ["ZZ Entropy Test mail with attachments", True])
        results["clipboard_files_key_all"] = file_drop_list()

        # Test 4: plain text on the clipboard still pastes as text.
        ps("Set-Clipboard -Value 'ZZ plain text'")
        results["plain_text_paste"] = m.run(OPEN_COMPOSE_AND_PASTE)

        results["console"] = m.run(CONSOLE_ERRORS)
    finally:
        print(json.dumps(results, indent=2, ensure_ascii=False))
        try:
            m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except Exception:
            pass
        time.sleep(3)
        if proc.poll() is None:
            proc.kill()
        if saved_clip:
            subprocess.run(["powershell", "-NoProfile", "-Command", "Set-Clipboard -Value $input"],
                           input=saved_clip, text=True, encoding="utf-8")


if __name__ == "__main__":
    main()
