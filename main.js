"use strict";

/*
 * 綜合型學科複習系統 v0.2.0
 * 功能：新增學科筆記（5 個關鍵字）→ 自動建立概念筆記 → 自動連結 → 學習缺口報告
 * 原則：只在標記區塊內寫入，不改動你原本寫的文字。
 */

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Modal,
  Notice,
  TFile,
  normalizePath,
  parseYaml,
} = require("obsidian");

const DEFAULT_SETTINGS = {
  conceptFolder: "概念",
  reportPath: "學習缺口報告.md",
  weakLinks: 1, // 連入筆記數 <= 此值，視為薄弱
  rootMinLinks: 3, // 空殼且連入筆記數 >= 此值，視為根深無果
  minDefinitionChars: 30, // 定義字數低於此值，視為薄弱
  autoRefreshOnStartup: true, // 開啟 Obsidian 時自動更新連結與報告
  startupDelaySec: 5, // 載入完成後延遲幾秒再開始，避免拖慢開啟速度
};

const AUTO_START = "<!-- auto-links:start -->";
const AUTO_END = "<!-- auto-links:end -->";
const SRC_START = "<!-- sources:start -->";
const SRC_END = "<!-- sources:end -->";

/* ======================= 純函式（可獨立測試） ======================= */

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|#^[\]]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeTag(name) {
  return String(name)
    .replace(/[\s#,[\]"'：:;，。]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function unique(list) {
  return Array.from(new Set(list));
}

function toList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") {
    return v
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function splitFrontmatter(text) {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { front: "", body: text };
  return { front: m[0], body: text.slice(m[0].length) };
}

function readFrontmatter(text, parse) {
  const { front } = splitFrontmatter(text);
  if (!front) return {};
  const yaml = front
    .replace(/^---\r?\n/, "")
    .replace(/\r?\n---[ \t]*(?:\r?\n)?$/, "");
  try {
    const obj = parse(yaml);
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};
  }
}

// inner === null：移除區塊；區塊不存在時，附加在檔案最後
function replaceBlock(text, start, end, inner) {
  const re = new RegExp("\\n*" + escapeRe(start) + "[\\s\\S]*?" + escapeRe(end));
  if (inner === null) {
    return text.replace(re, () => "");
  }
  const block = start + "\n" + inner + "\n" + end;
  if (re.test(text)) {
    return text.replace(re, () => "\n\n" + block);
  }
  return text.replace(/\s*$/, "") + "\n\n" + block + "\n";
}

function applyAutoBlock(text, linkLines) {
  if (!linkLines.length) return replaceBlock(text, AUTO_START, AUTO_END, null);
  const inner = "## 相關概念（自動）\n" + linkLines.join(" ");
  return replaceBlock(text, AUTO_START, AUTO_END, inner);
}

function applySourcesBlock(text, inner) {
  if (text.includes(SRC_START)) {
    return replaceBlock(text, SRC_START, SRC_END, inner);
  }
  return (
    text.replace(/\s*$/, "") +
    "\n\n## 來源筆記\n" +
    SRC_START +
    "\n" +
    inner +
    "\n" +
    SRC_END +
    "\n"
  );
}

function stripForMatching(text) {
  const { body } = splitFrontmatter(text);
  return body
    .replace(new RegExp(escapeRe(AUTO_START) + "[\\s\\S]*?" + escapeRe(AUTO_END), "g"), "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
}

function containsTerm(hay, term) {
  const ascii = /^[\x00-\x7f]+$/.test(term);
  let from = 0;
  for (;;) {
    const i = hay.indexOf(term, from);
    if (i === -1) return false;
    if (!ascii) return true;
    const before = i > 0 ? hay[i - 1] : "";
    const after = hay[i + term.length] || "";
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) return true;
    from = i + 1;
  }
}

// concepts: [{ path, terms: [name, ...aliases] }]；回傳被提到的概念路徑集合
function findMentions(text, concepts) {
  const hay = stripForMatching(text).toLowerCase();
  const hit = new Set();
  for (const c of concepts) {
    for (const term of c.terms) {
      const t = String(term).toLowerCase();
      if (t.length >= 2 && containsTerm(hay, t)) {
        hit.add(c.path);
        break;
      }
    }
  }
  return hit;
}

function extractWikilinks(text) {
  const out = [];
  const re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let m;
  while ((m = re.exec(stripForMatching(text)))) out.push(m[1].trim());
  return out;
}

// 回傳「我的定義」段落去掉空白與註解後的字數
function definitionChars(text) {
  const { body } = splitFrontmatter(text);
  const lines = body.split(/\r?\n/);
  let inSection = false;
  const out = [];
  for (const line of lines) {
    if (/^##\s+我的定義\s*$/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && /^#{1,2}\s+/.test(line)) break;
    if (inSection) out.push(line);
  }
  return out
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+/g, "").length;
}

function classify(c, s) {
  if (c.defChars === 0) {
    return c.incoming >= s.rootMinLinks ? "rootNoFruit" : "isolated";
  }
  if (c.defChars < s.minDefinitionChars || c.incoming <= s.weakLinks) return "weak";
  return "ok";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatNow(d) {
  return (
    d.getFullYear() +
    "-" +
    pad2(d.getMonth() + 1) +
    "-" +
    pad2(d.getDate()) +
    " " +
    pad2(d.getHours()) +
    ":" +
    pad2(d.getMinutes())
  );
}

// items: [{ name, link, incoming, defChars, group }]
function buildReport(items, settings, now) {
  const g = { rootNoFruit: [], isolated: [], weak: [], ok: [] };
  for (const it of items) g[it.group].push(it);
  g.rootNoFruit.sort((a, b) => b.incoming - a.incoming);
  g.isolated.sort((a, b) => b.incoming - a.incoming);
  g.weak.sort((a, b) => a.incoming - b.incoming);

  const lines = [];
  lines.push("# 學習缺口報告", "");
  lines.push("> 由「綜合型學科複習系統」自動產生，每次更新會覆寫此檔，請勿手動編輯。");
  lines.push("> 更新時間：" + formatNow(now), "");
  lines.push(
    `共 ${items.length} 個概念：根深無果 ${g.rootNoFruit.length}、孤立 ${g.isolated.length}、薄弱 ${g.weak.length}、尚可 ${g.ok.length}。`,
    ""
  );

  const section = (title, note, list, detail) => {
    lines.push("## " + title, "", note, "");
    if (!list.length) lines.push("（目前沒有）");
    for (const it of list) lines.push("- " + it.link + "　" + detail(it));
    lines.push("");
  };

  section(
    "根深無果（該收成了）",
    `連入 ${settings.rootMinLinks} 篇以上筆記，卻還沒寫下自己的定義。`,
    g.rootNoFruit,
    (it) => `連入 ${it.incoming} 篇`
  );
  section(
    "孤立概念",
    "有筆記連到它，但概念筆記的「我的定義」還是空的。",
    g.isolated,
    (it) => `連入 ${it.incoming} 篇`
  );
  section(
    "薄弱主題",
    `定義不到 ${settings.minDefinitionChars} 字，或連入筆記只有 ${settings.weakLinks} 篇以下。`,
    g.weak,
    (it) => `連入 ${it.incoming} 篇，定義 ${it.defChars} 字`
  );
  return lines.join("\n") + "\n";
}

function conceptTemplate(name) {
  return [
    "---",
    "type: concept",
    "aliases: []",
    "---",
    "# " + name,
    "",
    "## 我的定義",
    "<!-- 用自己的話寫下定義，這裡是「果實」。 -->",
    "",
    "## 來源筆記",
    SRC_START,
    "（尚無筆記連入）",
    SRC_END,
    "",
    "## 相關概念",
    "",
    "## 驗證警告",
    "<!-- 唯讀區：只有系統會寫入 -->",
    "",
  ].join("\n");
}

/* ============================== 外掛本體 ============================== */

class CreateNoteModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.data = { title: "", college: "", course: "", keywords: ["", "", "", "", ""] };
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "新增學科筆記" });

    new Setting(contentEl).setName("標題").addText((t) =>
      t.setPlaceholder("例如：第三週 邊際效用").onChange((v) => (this.data.title = v))
    );
    new Setting(contentEl).setName("學院").addText((t) =>
      t.setPlaceholder("例如：商學院").onChange((v) => (this.data.college = v))
    );
    new Setting(contentEl).setName("課程").addText((t) =>
      t.setPlaceholder("例如：經濟學").onChange((v) => (this.data.course = v))
    );
    for (let i = 0; i < 5; i++) {
      new Setting(contentEl)
        .setName("關鍵字 " + (i + 1))
        .addText((t) => t.onChange((v) => (this.data.keywords[i] = v)));
    }
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("建立")
        .setCta()
        .onClick(() => this.submit())
    );
  }

  onClose() {
    this.contentEl.empty();
  }

  async submit() {
    const title = sanitizeName(this.data.title);
    const kws = unique(this.data.keywords.map(sanitizeName).filter(Boolean));
    if (!title) {
      new Notice("請輸入標題");
      return;
    }
    if (!kws.length) {
      new Notice("至少輸入 1 個關鍵字");
      return;
    }
    this.close();
    await this.plugin.createCourseNote({
      title,
      college: this.data.college.trim(),
      course: this.data.course.trim(),
      kws,
    });
  }
}

class SettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    new Setting(containerEl)
      .setName("概念筆記資料夾")
      .setDesc("每個關鍵字的概念筆記會放在這裡")
      .addText((t) =>
        t.setValue(s.conceptFolder).onChange(async (v) => {
          s.conceptFolder = v.trim() || DEFAULT_SETTINGS.conceptFolder;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("缺口報告路徑")
      .setDesc("每次更新會覆寫這份筆記")
      .addText((t) =>
        t.setValue(s.reportPath).onChange(async (v) => {
          s.reportPath = v.trim() || DEFAULT_SETTINGS.reportPath;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("開啟 Obsidian 時自動更新")
      .setDesc("載入完成後在背景更新自動連結與缺口報告；考試週想省電可關閉")
      .addToggle((t) =>
        t.setValue(s.autoRefreshOnStartup).onChange(async (v) => {
          s.autoRefreshOnStartup = v;
          await this.plugin.saveSettings();
        })
      );
    this.numberSetting(containerEl, "startupDelaySec", "自動更新延遲（秒）", "載入完成後等待幾秒再開始，避免拖慢開啟速度");

    this.numberSetting(containerEl, "weakLinks", "薄弱門檻：連入筆記數", "連入筆記數小於等於此值時，視為薄弱主題");
    this.numberSetting(containerEl, "rootMinLinks", "根深無果門檻：連入筆記數", "定義為空且連入筆記數大於等於此值時，提醒該收成了");
    this.numberSetting(containerEl, "minDefinitionChars", "薄弱門檻：定義字數", "「我的定義」少於此字數時，視為薄弱主題");
  }

  numberSetting(el, key, name, desc) {
    new Setting(el)
      .setName(name)
      .setDesc(desc)
      .addText((t) =>
        t.setValue(String(this.plugin.settings[key])).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n >= 0) {
            this.plugin.settings[key] = n;
            await this.plugin.saveSettings();
          }
        })
      );
  }
}

class SubjectReviewPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.busy = false;

    this.addCommand({
      id: "create-course-note",
      name: "新增學科筆記（輸入關鍵字）",
      callback: () => new CreateNoteModal(this.app, this).open(),
    });
    this.addCommand({
      id: "refresh-links-and-report",
      name: "更新自動連結並產生學習缺口報告",
      callback: () => this.refreshAll(true),
    });
    this.addRibbonIcon("network", "更新連結與缺口報告", () => this.refreshAll(true));
    this.addSettingTab(new SettingTab(this.app, this));

    // 等 Obsidian 完全載入後，在背景自動更新（可在設定中關閉）
    this.app.workspace.onLayoutReady(() => {
      if (!this.settings.autoRefreshOnStartup) return;
      const delay = Math.max(0, Number(this.settings.startupDelaySec) || 0) * 1000;
      this.registerInterval(
        window.setTimeout(() => this.autoRefresh(), delay)
      );
    });
  }

  async autoRefresh() {
    const result = await this.refreshAll(false);
    if (result && result.changed > 0) {
      new Notice("自動更新：" + result.changed + " 篇筆記的相關概念已更新");
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /* ---------- 檔案工具 ---------- */

  conceptPrefix() {
    return normalizePath(this.settings.conceptFolder) + "/";
  }

  async ensureFolder(path) {
    const parts = normalizePath(path).split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur = cur ? cur + "/" + p : p;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        await this.app.vault.createFolder(cur);
      }
    }
  }

  getConceptFiles() {
    const prefix = this.conceptPrefix();
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.path.startsWith(prefix))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getRegularFiles() {
    const prefix = this.conceptPrefix();
    const report = normalizePath(this.settings.reportPath);
    return this.app.vault
      .getMarkdownFiles()
      .filter(
        (f) =>
          !f.path.startsWith(prefix) &&
          f.path !== report &&
          !f.path.startsWith(".obsidian/")
      )
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async ensureConceptNotes(names) {
    await this.ensureFolder(this.settings.conceptFolder);
    for (const name of names) {
      const path = normalizePath(this.settings.conceptFolder + "/" + name + ".md");
      if (!this.app.vault.getAbstractFileByPath(path)) {
        await this.app.vault.create(path, conceptTemplate(name));
      }
    }
  }

  /* ---------- 新增學科筆記 ---------- */

  async createCourseNote({ title, college, course, kws }) {
    const path = normalizePath(title + ".md");
    if (this.app.vault.getAbstractFileByPath(path)) {
      new Notice("已經有同名筆記：" + title);
      return;
    }
    const tags = [];
    if (college) tags.push("院/" + sanitizeTag(college));
    if (course) tags.push("課/" + sanitizeTag(course));

    const front = [
      "---",
      "keywords: " + JSON.stringify(kws),
      "tags: " + JSON.stringify(tags),
      "---",
      "",
    ].join("\n");
    const file = await this.app.vault.create(path, front + "\n# " + title + "\n\n");

    await this.ensureConceptNotes(kws);
    await this.refreshAll(false);
    await this.app.workspace.getLeaf(false).openFile(file);
    new Notice("已建立「" + title + "」與 " + kws.length + " 個關鍵字的概念筆記");
  }

  /* ---------- 更新連結與報告 ---------- */

  async refreshAll(notify) {
    if (this.busy) {
      if (notify) new Notice("正在更新中，請稍候");
      return;
    }
    this.busy = true;
    try {
      return await this._refreshAll(notify);
    } catch (e) {
      console.error("[學科複習系統]", e);
      new Notice("更新失敗：" + (e && e.message ? e.message : e));
    } finally {
      this.busy = false;
    }
  }

  async _refreshAll(notify) {
    const { vault, metadataCache } = this.app;
    const conceptFiles = this.getConceptFiles();
    if (!conceptFiles.length) {
      if (notify) new Notice("還沒有概念筆記。請先用「新增學科筆記」建立。");
      return { changed: 0 };
    }

    // 讀取概念筆記（名稱、別名、定義字數）
    const concepts = [];
    for (const f of conceptFiles) {
      const text = await vault.cachedRead(f);
      const fm = readFrontmatter(text, parseYaml);
      concepts.push({
        file: f,
        path: f.path,
        name: f.basename,
        terms: unique([f.basename, ...toList(fm.aliases)]),
        defChars: definitionChars(text),
        text,
      });
    }
    const byTerm = new Map();
    for (const c of concepts) {
      for (const t of c.terms) {
        const k = t.toLowerCase();
        if (!byTerm.has(k)) byTerm.set(k, c);
      }
    }
    const sources = new Map(concepts.map((c) => [c.path, new Set()]));

    // 一般筆記：找出相關概念，寫入自動區塊
    let changed = 0;
    for (const f of this.getRegularFiles()) {
      const text = await vault.cachedRead(f);
      const hits = findMentions(text, concepts);

      const fm = readFrontmatter(text, parseYaml);
      for (const kw of toList(fm.keywords)) {
        const c = byTerm.get(kw.toLowerCase()) || byTerm.get(sanitizeName(kw).toLowerCase());
        if (c) hits.add(c.path);
      }
      for (const link of extractWikilinks(text)) {
        const dest = metadataCache.getFirstLinkpathDest(link, f.path);
        if (dest && sources.has(dest.path)) hits.add(dest.path);
      }

      const linkLines = [];
      for (const c of concepts) {
        if (!hits.has(c.path)) continue;
        sources.get(c.path).add(f);
        linkLines.push("[[" + metadataCache.fileToLinktext(c.file, f.path) + "|" + c.name + "]]");
      }
      if (applyAutoBlock(text, linkLines) !== text) {
        await vault.process(f, (data) => applyAutoBlock(data, linkLines));
        changed++;
      }
    }

    // 概念筆記：更新「來源筆記」區塊
    for (const c of concepts) {
      const srcs = Array.from(sources.get(c.path)).sort((a, b) => a.path.localeCompare(b.path));
      const inner = srcs.length
        ? srcs
            .map((s) => "- [[" + metadataCache.fileToLinktext(s, c.path) + "|" + s.basename + "]]")
            .join("\n")
        : "（尚無筆記連入）";
      if (applySourcesBlock(c.text, inner) !== c.text) {
        await vault.process(c.file, (data) => applySourcesBlock(data, inner));
      }
    }

    // 缺口報告
    const reportPath = normalizePath(this.settings.reportPath);
    const items = concepts.map((c) => {
      const incoming = sources.get(c.path).size;
      const item = { name: c.name, incoming, defChars: c.defChars };
      item.group = classify(item, this.settings);
      item.link = "[[" + metadataCache.fileToLinktext(c.file, reportPath) + "|" + c.name + "]]";
      return item;
    });
    const report = buildReport(items, this.settings, new Date());

    let reportFile = vault.getAbstractFileByPath(reportPath);
    if (reportFile instanceof TFile) {
      await vault.modify(reportFile, report);
    } else {
      const slash = reportPath.lastIndexOf("/");
      if (slash > 0) await this.ensureFolder(reportPath.slice(0, slash));
      reportFile = await vault.create(reportPath, report);
    }

    if (notify) {
      new Notice("已更新 " + changed + " 篇筆記的自動連結；缺口報告已更新");
      await this.app.workspace.getLeaf(false).openFile(reportFile);
    }
    return { changed };
  }
}

module.exports = SubjectReviewPlugin;
module.exports.__test = {
  sanitizeName,
  sanitizeTag,
  splitFrontmatter,
  readFrontmatter,
  replaceBlock,
  applyAutoBlock,
  applySourcesBlock,
  findMentions,
  extractWikilinks,
  definitionChars,
  classify,
  buildReport,
  conceptTemplate,
  DEFAULT_SETTINGS,
};
