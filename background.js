// Marker text put on the system clipboard when attachments of a displayed
// message are copied. Must match the prefix used in the compose scripts.
const COPIED_ATTACHMENTS_MARKER = "\u{1F4CE}⁣";
const MENU_COPY_ATTACHMENTS = "copy-attachments";
const COMMAND_COPY_ATTACHMENTS = "copy-attachments";

// Attachments copied from a displayed message, kept until the next copy.
let copiedAttachments = { marker: null, files: [], onSystemClipboard: false };

async function prepareComposeTab(tab) {
    if (tab.type != "messageCompose") {
        return;
    }

    const { isPlainText } = await messenger.compose.getComposeDetails(tab.id);
    if (isPlainText) {
        await messenger.tabs.executeScript(tab.id, {
            file: "compose_plaintext.js"
        });
    } else {
        await messenger.tabs.executeScript(tab.id, {
            file: "compose.js"
        });
    }
}

async function attachFiles(tabId, files) {
    for (let file of files) {
        await messenger.compose.addAttachment(tabId, { file });
    }
}

// The paste event only carries the first file of a pasted file list. Ask the
// system clipboard for the complete list and attach all files. Returns false,
// if there is no such list, so the caller falls back to the paste event data.
async function attachClipboardFileList(tabId, eventFiles) {
    try {
        let { files, pathCount } = await messenger.ClipboardFiles.getFiles(tabId);
        // Attachments copied from a displayed message and still on the
        // clipboard: attach the originals, which carry the original names.
        let copied = copiedAttachments.files;
        if (
            copiedAttachments.onSystemClipboard &&
            files.length == copied.length &&
            files.every((file, i) => file.size == copied[i].size)
        ) {
            await attachFiles(tabId, copied);
            return true;
        }
        if (!files.length) {
            // A file list without anything attachable (an empty folder) is
            // done, the paste event would carry the folder as an empty file.
            return pathCount > 0;
        }
        // A single file, which is the one carried by the paste event, is
        // handled by the compose script (attach or embed for images). A
        // single pasted folder arrives here as an archive instead.
        if (
            files.length == 1 &&
            eventFiles.length == 1 &&
            files[0].name == eventFiles[0].name &&
            files[0].size == eventFiles[0].size
        ) {
            return false;
        }
        await attachFiles(tabId, files);
        return true;
    } catch (ex) {
        console.error(ex);
        return false;
    }
}

// Attach the attachments copied from a displayed message, if the marker text
// on the clipboard still belongs to them.
async function pasteCopiedAttachments(tabId, marker) {
    if (!copiedAttachments.files.length || !copiedAttachments.marker || marker != copiedAttachments.marker) {
        return false;
    }
    await attachFiles(tabId, copiedAttachments.files);
    return true;
}

function notify(messageName, substitutions) {
    return messenger.notifications.create({
        type: "basic",
        iconUrl: "assets/icon64.png",
        title: messenger.i18n.getMessage("notificationTitle"),
        message: messenger.i18n.getMessage(messageName, substitutions)
    });
}

async function getDisplayedMessageOfTab(tabId) {
    try {
        let displayed = await messenger.messageDisplay.getDisplayedMessages(tabId);
        // Older versions return an array, newer versions a MessageList.
        let messages = Array.isArray(displayed) ? displayed : displayed.messages;
        return messages.length == 1 ? messages[0] : null;
    } catch (ex) {
        // Not a tab displaying messages.
        return null;
    }
}

// Returns the message displayed in the given tab. A click in the context menu
// of an attachment reports the embedded message pane instead of the tab the
// user is looking at, which has no displayed message, so fall back to the
// active tab of its window.
async function getDisplayedMessage(tab) {
    let message = await getDisplayedMessageOfTab(tab.id);
    if (message) {
        return message;
    }
    let queries = [{ active: true, lastFocusedWindow: true }];
    if (tab.windowId !== undefined) {
        queries.unshift({ active: true, windowId: tab.windowId });
    }
    for (let query of queries) {
        try {
            for (let activeTab of await messenger.tabs.query(query)) {
                message = await getDisplayedMessageOfTab(activeTab.id);
                if (message) {
                    return message;
                }
            }
        } catch (ex) {
            console.error(ex);
        }
    }
    return null;
}

// Copy the given attachments (or all attachments) of the message displayed in
// the given tab, so they can be pasted into a message being composed.
async function copyAttachments(tab, attachments) {
    let message = await getDisplayedMessage(tab);
    if (!message) {
        // Stay silent for the shortcut being used somewhere else.
        if (attachments) {
            console.error("Copy attachments: no displayed message found for tab", tab);
            await notify("notificationCopyFailed");
        }
        return;
    }

    try {
        if (!attachments) {
            attachments = await messenger.messages.listAttachments(message.id);
        }
        if (!attachments.length) {
            await notify("notificationNoAttachments");
            return;
        }

        let files = [];
        for (let attachment of attachments) {
            files.push(await messenger.messages.getAttachmentFile(message.id, attachment.partName));
        }

        // Put the files onto the system clipboard, so they can be pasted into
        // other programs as well. Where that is not supported, fall back to
        // a marker text, which only the compose window understands.
        let onSystemClipboard = false;
        try {
            onSystemClipboard = await messenger.ClipboardFiles.setFiles(files);
        } catch (ex) {
            console.error(ex);
        }
        let marker = null;
        if (!onSystemClipboard) {
            marker = `${COPIED_ATTACHMENTS_MARKER} ${files.map(f => f.name).join(", ")}`;
            await navigator.clipboard.writeText(marker);
        }
        copiedAttachments = { marker, files, onSystemClipboard };
        await notify("notificationCopied", [`${files.length}`]);
    } catch (ex) {
        console.error(ex);
        await notify("notificationCopyFailed");
    }
}

// Listen for messages from the compose script.
messenger.runtime.onMessage.addListener((info, sender, sendResponse) => {
    switch (info.command) {
        case "addAttachment":
            return browser.compose.addAttachment(sender.tab.id, { file: info.file });
        case "attachClipboardFileList":
            return attachClipboardFileList(sender.tab.id, info.eventFiles || []);
        case "pasteCopiedAttachments":
            return pasteCopiedAttachments(sender.tab.id, info.marker);
        default:
            return false;
    }
});

// Context menu entry on the attachments of a displayed message.
messenger.menus.create({
    id: MENU_COPY_ATTACHMENTS,
    title: messenger.i18n.getMessage("menuCopyAttachments"),
    contexts: ["message_attachments", "all_message_attachments"]
});
messenger.menus.onClicked.addListener((info, tab) => {
    if (info.menuItemId == MENU_COPY_ATTACHMENTS) {
        copyAttachments(tab, info.attachments);
    }
});

// Keyboard shortcut to copy all attachments of the displayed message.
messenger.commands.onCommand.addListener(async (command, tab) => {
    if (command != COMMAND_COPY_ATTACHMENTS) {
        return;
    }
    if (!tab) {
        [tab] = await messenger.tabs.query({ active: true, currentWindow: true });
    }
    if (tab) {
        copyAttachments(tab);
    }
});

// Ctrl+C pressed on the selected attachments of a displayed message.
messenger.ClipboardFiles.onCopyRequested.addListener(async partNames => {
    let [tab] = await messenger.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) {
        copyAttachments(tab, partNames.map(partName => ({ partName })));
    }
});

// Load compose script into all open compose windows.
messenger.tabs.query({ type: "messageCompose" }).then(async composeTabs => {
    for (let composeTab of composeTabs) {
        await prepareComposeTab(composeTab);
    }
});

// Load compose script into any new compose window being opened.
messenger.tabs.onCreated.addListener(prepareComposeTab);
