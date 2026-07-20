"use strict";

const {
  Plugin,
  Modal,
  Notice,
  Setting,
  PluginSettingTab,
  TFile,
  normalizePath,
} = require("obsidian");

const DEFAULT_SETTINGS = {
  hookNewNote: true, // intercept Obsidian's native "New note" and tidy it on naming
  lowercase: true, // lowercase the title before applying the pattern
  pattern: "\\s+", // regex of what to replace (default: runs of whitespace)
  flags: "g", // regex flags
  replacement: "-", // what each match becomes
  trimChar: "-", // strip this char from both ends of the result ("" disables)
  addAliases: true, // also write the original title to the "aliases" list
  keepPreviousAliases: true, // on rename, keep prior titles as aliases (vs. replace with just the new one)
  newNoteFolder: "", // vault-relative folder for new notes ("" = vault root)
};

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = class TidyTitles extends Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new TidyTitlesSettingTab(this.app, this));

    // freshly created empty notes awaiting their first naming; and renames we trigger ourselves
    this.pending = new Set();
    this.skipRename = new Set();

    // Register vault hooks only after layout is ready, so we don't fire on the
    // bulk "create" events emitted while the vault loads at startup.
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => this.onCreate(file))
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) =>
          this.onRename(file, oldPath)
        )
      );
    });

    this.addCommand({
      id: "new-note-from-title",
      name: "New note from title",
      callback: () =>
        new TitleModal(this.app, this, (title) => this.createNote(title)).open(),
    });

    this.addCommand({
      id: "rename-current-note",
      name: "Rename current note to slug of its title",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.renameCurrentNote(file);
        return true;
      },
    });

    this.addCommand({
      id: "rename-note-title",
      name: "Rename note title",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !(file instanceof TFile) || file.extension !== "md")
          return false;
        if (!checking) this.openRetitleModal(file);
        return true;
      },
    });

    // right-click a note (file explorer, tab, or in the editor) to retitle it
    const addRetitleItem = (menu, file) => {
      if (!(file instanceof TFile) || file.extension !== "md") return;
      menu.addItem((item) =>
        item
          .setTitle("Rename note title…")
          .setIcon("pencil")
          .onClick(() => this.openRetitleModal(file))
      );
      // Obsidian's menu API has no "insert before" for core items, so nudge our
      // freshly-added item to sit just above the native "Rename…". Guarded: if
      // the internals ever change, it just stays where addItem put it.
      try {
        const items = menu.items;
        const ours = items.pop();
        const idx = items.findIndex(
          (i) => i && i.dom && /^Rename/.test((i.dom.textContent || "").trim())
        );
        items.splice(idx >= 0 ? idx : items.length, 0, ours);
      } catch (e) {
        /* leave at default position */
      }
    };
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) =>
        addRetitleItem(menu, file)
      )
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) =>
        addRetitleItem(menu, view && view.file)
      )
    );

    this.addCommand({
      id: "rename-current-folder",
      name: "Rename current note's folder to a slug",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const folder = file && file.parent;
        if (!folder || folder.isRoot()) return false;
        if (!checking) this.renameFolder(folder);
        return true;
      },
    });
  }

  // ---- core transform ----
  slugify(title) {
    const s = this.settings;
    let out = s.lowercase ? title.toLowerCase() : title;
    out = out.normalize("NFC");
    try {
      out = out.replace(new RegExp(s.pattern, s.flags), s.replacement);
    } catch (e) {
      new Notice("Tidy Titles: invalid regex pattern/flags — using raw title");
    }
    if (s.trimChar) {
      const t = escapeRegex(s.trimChar);
      try {
        out = out.replace(new RegExp(`^(?:${t})+|(?:${t})+$`, "g"), "");
      } catch (e) {
        /* ignore */
      }
    }
    return out.trim() || "untitled";
  }

  // ---- native "New note" hook ----
  // Obsidian creates "Untitled.md" then lets you type the name (a rename). We
  // remember the new empty note here, then act when it is first named.
  onCreate(file) {
    if (!this.settings.hookNewNote) return;
    if (!(file instanceof TFile) || file.extension !== "md") return;
    this.pending.add(file.path);
  }

  async onRename(file, oldPath) {
    // ignore the rename we trigger ourselves below
    if (this.skipRename.has(file.path)) {
      this.skipRename.delete(file.path);
      return;
    }
    const wasPending = this.pending.delete(oldPath);
    if (!this.settings.hookNewNote || !wasPending) return;
    if (!(file instanceof TFile) || file.extension !== "md") return;

    // Only treat as a brand-new note if it's still empty — this is the "New
    // note → type a name" flow, and it avoids clobbering content or ordinary
    // manual renames of existing notes.
    let content = "";
    try {
      content = await this.app.vault.read(file);
    } catch (e) {
      return;
    }
    if (content.trim() !== "") return;

    const title = file.basename; // the name the user just typed
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.title = title;
      if (this.settings.addAliases) fm.aliases = [title];
    });

    const slug = this.slugify(title);
    const parent =
      file.parent && !file.parent.isRoot() ? file.parent.path : "";
    const target = this.uniqueNotePath(parent, slug, file.path);
    if (target !== file.path) {
      this.skipRename.add(target);
      await this.app.fileManager.renameFile(file, target);
    }
  }

  // returns a vault path "<folder>/<slug>.md" that doesn't collide (ignorePath is allowed to match)
  uniqueNotePath(folder, slug, ignorePath) {
    const base = folder ? `${folder}/${slug}` : slug;
    let candidate = normalizePath(`${base}.md`);
    let i = 2;
    while (
      this.app.vault.getAbstractFileByPath(candidate) &&
      candidate !== ignorePath
    ) {
      candidate = normalizePath(`${base}-${i}.md`);
      i++;
    }
    return candidate;
  }

  // ---- commands ----
  async createNote(title) {
    const slug = this.slugify(title);
    const folder = (this.settings.newNoteFolder || "").replace(/^\/+|\/+$/g, "");
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
      try {
        await this.app.vault.createFolder(folder);
      } catch (e) {
        /* may already exist */
      }
    }
    const path = this.uniqueNotePath(folder, slug);
    const file = await this.app.vault.create(path, "");
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.title = title;
      if (this.settings.addAliases) fm.aliases = [title];
    });
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  async renameCurrentNote(file) {
    const cache = this.app.metadataCache.getFileCache(file);
    const title =
      (cache && cache.frontmatter && cache.frontmatter.title) || file.basename;
    const slug = this.slugify(String(title));
    const parent =
      file.parent && !file.parent.isRoot() ? file.parent.path : "";
    const path = this.uniqueNotePath(parent, slug, file.path);
    if (path === file.path) {
      new Notice("Tidy Titles: filename is already tidy");
      return;
    }
    await this.app.fileManager.renameFile(file, path);
    new Notice(`Tidy Titles: renamed → ${path}`);
  }

  // open the title modal for an existing note, prefilled with its current title
  openRetitleModal(file) {
    const cache = this.app.metadataCache.getFileCache(file);
    const current =
      (cache && cache.frontmatter && cache.frontmatter.title) || file.basename;
    new TitleModal(this.app, this, (title) => this.retitleNote(file, title), {
      initial: String(current),
      heading: "Rename note title",
      cta: "Rename",
    }).open();
  }

  // set a new human title on an existing note: write frontmatter and re-slugify the filename
  async retitleNote(file, title) {
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.title = title;
      if (this.settings.addAliases) {
        if (this.settings.keepPreviousAliases) {
          // keep any existing aliases (manual or from earlier renames), add the new title
          const prev = Array.isArray(fm.aliases)
            ? fm.aliases
            : fm.aliases
            ? [fm.aliases]
            : [];
          if (!prev.includes(title)) prev.unshift(title);
          fm.aliases = prev;
        } else {
          fm.aliases = [title];
        }
      }
    });

    const slug = this.slugify(title);
    const parent =
      file.parent && !file.parent.isRoot() ? file.parent.path : "";
    const target = this.uniqueNotePath(parent, slug, file.path);
    if (target !== file.path) {
      await this.app.fileManager.renameFile(file, target);
      new Notice(`Tidy Titles: renamed → ${target}`);
    }
  }

  async renameFolder(folder) {
    const slug = this.slugify(folder.name);
    const parentPath =
      folder.parent && !folder.parent.isRoot() ? folder.parent.path : "";
    const target = normalizePath(parentPath ? `${parentPath}/${slug}` : slug);
    if (target === folder.path) {
      new Notice("Tidy Titles: folder name is already tidy");
      return;
    }
    let candidate = target;
    let i = 2;
    while (
      this.app.vault.getAbstractFileByPath(candidate) &&
      candidate !== folder.path
    ) {
      candidate = normalizePath(`${target}-${i}`);
      i++;
    }
    await this.app.fileManager.renameFile(folder, candidate);
    new Notice(`Tidy Titles: folder renamed → ${candidate}`);
  }

  // ---- settings persistence ----
  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
};

// ---- title prompt with live preview ----
class TitleModal extends Modal {
  constructor(app, plugin, onSubmit, opts = {}) {
    super(app);
    this.plugin = plugin;
    this.onSubmit = onSubmit;
    this.value = opts.initial || "";
    this.heading = opts.heading || "New note title";
    this.cta = opts.cta || "Create";
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: this.heading });

    const input = contentEl.createEl("input", { type: "text" });
    input.style.width = "100%";
    input.placeholder = "e.g. This is my Node";
    input.value = this.value;

    const preview = contentEl.createEl("div");
    preview.style.marginTop = "0.5em";
    preview.style.opacity = "0.7";
    preview.style.fontFamily = "var(--font-monospace)";

    const update = () => {
      this.value = input.value;
      const v = input.value.trim();
      preview.setText(v ? `→ ${this.plugin.slugify(v)}.md` : "");
    };
    input.addEventListener("input", update);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.submit();
      }
    });

    const btn = contentEl.createEl("button", { text: this.cta });
    btn.style.marginTop = "0.75em";
    btn.addEventListener("click", () => this.submit());

    window.setTimeout(() => {
      input.focus();
      input.select();
      update();
    }, 0);
  }

  submit() {
    const v = this.value.trim();
    if (!v) {
      new Notice("Tidy Titles: title is empty");
      return;
    }
    this.close();
    this.onSubmit(v);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---- settings tab ----
class TidyTitlesSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Hook Obsidian's \"New note\"")
      .setDesc(
        "When you create a note and type its name, slugify the filename and add the title/aliases frontmatter automatically. Only applies to new, empty notes."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.hookNewNote).onChange(async (v) => {
          this.plugin.settings.hookNewNote = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Lowercase")
      .setDesc("Lowercase the title before applying the pattern.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.lowercase).onChange(async (v) => {
          this.plugin.settings.lowercase = v;
          await this.plugin.saveSettings();
          this.refreshPreview();
        })
      );

    new Setting(containerEl)
      .setName("Pattern")
      .setDesc(
        "Regex of characters to replace. Default \\s+ (whitespace). For a strict slug that drops punctuation use [^\\p{L}\\p{N}]+ with flags 'gu' (keeps å ä ö)."
      )
      .addText((t) =>
        t.setValue(this.plugin.settings.pattern).onChange(async (v) => {
          this.plugin.settings.pattern = v;
          await this.plugin.saveSettings();
          this.refreshPreview();
        })
      );

    new Setting(containerEl)
      .setName("Flags")
      .setDesc("Regex flags, e.g. g, gu, gi.")
      .addText((t) =>
        t.setValue(this.plugin.settings.flags).onChange(async (v) => {
          this.plugin.settings.flags = v;
          await this.plugin.saveSettings();
          this.refreshPreview();
        })
      );

    new Setting(containerEl)
      .setName("Replacement")
      .setDesc("String each match is replaced with.")
      .addText((t) =>
        t.setValue(this.plugin.settings.replacement).onChange(async (v) => {
          this.plugin.settings.replacement = v;
          await this.plugin.saveSettings();
          this.refreshPreview();
        })
      );

    new Setting(containerEl)
      .setName("Trim character")
      .setDesc("Strip this character from the start/end of the result (blank to disable).")
      .addText((t) =>
        t.setValue(this.plugin.settings.trimChar).onChange(async (v) => {
          this.plugin.settings.trimChar = v;
          await this.plugin.saveSettings();
          this.refreshPreview();
        })
      );

    new Setting(containerEl)
      .setName("Add aliases")
      .setDesc("Also write the original title to the frontmatter 'aliases' list.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.addAliases).onChange(async (v) => {
          this.plugin.settings.addAliases = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Keep previous aliases on rename")
      .setDesc(
        "When you rename a note's title, keep earlier titles in the 'aliases' list so old links still resolve. Turn off to replace aliases with just the new title (tidier, but breaks links that used the old title). Only applies when 'Add aliases' is on."
      )
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.keepPreviousAliases)
          .onChange(async (v) => {
            this.plugin.settings.keepPreviousAliases = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("New note folder")
      .setDesc("Vault-relative folder for new notes (blank = vault root).")
      .addText((t) =>
        t.setValue(this.plugin.settings.newNoteFolder).onChange(async (v) => {
          this.plugin.settings.newNoteFolder = v;
          await this.plugin.saveSettings();
        })
      );

    this.previewEl = containerEl.createEl("p");
    this.previewEl.style.opacity = "0.7";
    this.previewEl.style.fontFamily = "var(--font-monospace)";
    this.refreshPreview();
  }

  refreshPreview() {
    if (!this.previewEl) return;
    const sample = "This is my Node: Übergång!";
    this.previewEl.setText(
      `Preview:  "${sample}"  →  ${this.plugin.slugify(sample)}.md`
    );
  }
}
