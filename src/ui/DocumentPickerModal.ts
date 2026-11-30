import { App, FuzzySuggestModal, TFile } from "obsidian";
import { isSupportedFile } from "../types";

/**
 * Fuzzy picker over every PDF and Markdown note in the vault. Used by the
 * "选择文件" command and the reader welcome screen.
 */
export class DocumentPickerModal extends FuzzySuggestModal<TFile> {
  private readonly choose: (file: TFile) => void;

  constructor(app: App, choose: (file: TFile) => void) {
    super(app);
    this.choose = choose;
    this.setPlaceholder("选择 PDF 或 Markdown…");
    this.emptyStateText = "书库里还没有 PDF 或 Markdown 文件。";
  }

  getItems(): TFile[] {
    return this.app.vault
      .getFiles()
      .filter((file) => isSupportedFile(file))
      .sort((a, b) => (b.stat?.mtime ?? 0) - (a.stat?.mtime ?? 0));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.choose(file);
  }
}
