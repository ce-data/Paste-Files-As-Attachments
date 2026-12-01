// Prefix of the marker text put on the clipboard by the background script,
// when attachments of a displayed message have been copied.
const COPIED_ATTACHMENTS_MARKER = "\u{1F4CE}⁣";

function fileToDataUri(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      resolve(reader.result); // this will be the data URI
    };

    reader.onerror = (error) => {
      reject(error);
    };

    reader.readAsDataURL(file);
  });
}

document.addEventListener("paste", async event => {
  // The clipboard data is only accessible while the event is being dispatched.
  const files = [...event.clipboardData.files];

  const types = [...event.clipboardData.types];
  const text = event.clipboardData.getData("text/plain");
  if (!files.length && text.startsWith(COPIED_ATTACHMENTS_MARKER)) {
    event.preventDefault();
    const pasted = await messenger.runtime.sendMessage({ command: "pasteCopiedAttachments", marker: text });
    if (!pasted) {
      document.execCommand("insertText", false, text);
    }
    return;
  }

  // A pasted folder may not show up as a file. Anything else without files
  // (text, HTML) is left to the editor.
  const mayBeFolder = !types.length || types.includes("Files") || types.includes("application/x-moz-file");
  if (!files.length && !mayBeFolder) {
    return;
  }

  event.preventDefault();
  // The event only carries the first file of a pasted file list and no
  // folders, so ask for the complete list first.
  const eventFiles = files.map(file => ({ name: file.name, size: file.size }));
  if (await messenger.runtime.sendMessage({ command: "attachClipboardFileList", eventFiles })) {
    return;
  }
  for (let file of files) {
    if (file.type.startsWith("image/")) {
      let attach = window.confirm(`Pasted image detected: Click OK to continue and attach "${file.name}", or abort to embed it into the message directly.`);
      if (!attach) {
        document.execCommand('insertHtml', false, `<img src="${await fileToDataUri(file)}" alt="">`);
        continue;
      }
    }
    await messenger.runtime.sendMessage({ command: "addAttachment", file });
  }
});
