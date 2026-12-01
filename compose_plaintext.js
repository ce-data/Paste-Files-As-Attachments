// Prefix of the marker text put on the clipboard by the background script,
// when attachments of a displayed message have been copied.
const COPIED_ATTACHMENTS_MARKER = "\u{1F4CE}⁣";

document.addEventListener("paste", async event => {
  // The clipboard data is only accessible while the event is being dispatched.
  const files = [...event.clipboardData.files];

  if (!files.length) {
    const text = event.clipboardData.getData("text/plain");
    if (!text.startsWith(COPIED_ATTACHMENTS_MARKER)) {
      return;
    }
    event.preventDefault();
    const pasted = await messenger.runtime.sendMessage({ command: "pasteCopiedAttachments", marker: text });
    if (!pasted) {
      document.execCommand("insertText", false, text);
    }
    return;
  }

  event.preventDefault();
  // The event only carries the first file of a pasted file list.
  if (await messenger.runtime.sendMessage({ command: "attachClipboardFileList" })) {
    return;
  }
  for (let file of files) {
    await messenger.runtime.sendMessage({ command: "addAttachment", file });
  }
});
