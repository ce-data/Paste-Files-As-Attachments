# Paste Files as Attachments

This Thunderbird Add-on fills the gap left by the modernized [Attach-From-Clipboard Add-on][1], which is no longer able to paste files from the clipboard as attachments after [migrating away from legacy Mozilla code][2].

The original Add-on directly accessed the clipboard and allowed its contents (e.g., screenshots) to be pasted as attachments. However, modern Web APIs do not permit access to clipboard files, making that approach unworkable today.

This Add-on takes a different approach. Instead of accessing the clipboard directly, it listens for the standard `paste` event. Thunderbird does not normally handle pasted files (pasting a file into the compose window has no effect). With this Add-on installed, pasted files are extracted from the event and automatically added as attachments.

[1]: https://addons.thunderbird.net/addon/attach-from-clipboard/  
[2]: https://github.com/mganss/AttachFromClipboard/issues/22#issuecomment-2912962119

## ce-data fork

This fork (branch `ce-data`, add-on id `paste-files-as-attachments@ce-data.de`) adds:

- **Pasting several files at once** ([#2][3], Windows only): the paste event only carries the first file of a
  copied file list, so the Experiment API `ClipboardFiles` reads the complete list (`CF_HDROP`) from the Windows
  clipboard. With a single file or a pasted image the behaviour is unchanged.
- **Pasting folders** (Windows only): a copied folder is attached as one zip archive `<folder>.zip`, which
  keeps its sub-folders. Empty folders are ignored. The archives are kept in the temp directory until
  Thunderbird quits.
- **Ctrl+C on attachments**: with the attachment list of a displayed message focused, `Ctrl+C` copies the
  selected attachments (`Ctrl+A` selects all of them, which Thunderbird does itself).
- **Dropping folders**: a folder dragged onto the compose window is attached as a zip archive as well
  (Thunderbird itself ignores dropped folders). Files dropped together with it are attached as usual.
- While a folder is packed, the status bar of the compose window shows a text and a progress bar, and
  the mouse pointer turns into the busy pointer.
- **Copying attachments from a displayed message** ([#3][4]): context menu entry "Copy attachments" on an
  attachment or the attachment bar, or the shortcut `Alt+Shift+C` (all attachments). Pasting into a message
  being composed attaches them. On Windows the attachments are written to a temporary folder and put on the
  system clipboard as a file list (`ClipboardFiles.setFiles()`), so they can also be pasted into Explorer or
  other programs; the temporary files are removed on the next copy and when Thunderbird quits. On other
  platforms the attachments are kept inside the add-on and a marker text on the clipboard tells the compose
  window to use them.

Build: `sh build.sh` writes `dist/paste-files-as-attachments-<version>.xpi`.
Test: `python test/run_test.py <addon dir> <work dir>` starts a second Thunderbird with a throwaway profile and
drives it over Marionette. It overwrites the system clipboard while running.

[3]: https://github.com/thunderbird-community/Paste-Files-As-Attachments/issues/2
[4]: https://github.com/thunderbird-community/Paste-Files-As-Attachments/issues/3
