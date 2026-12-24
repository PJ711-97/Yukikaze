"use strict";

/*
 * 綜合型學科複習系統 v0.4.0
 * 功能：新增學科筆記（5 個關鍵字）→ 自動建立概念筆記 → 自動連結 → 學習缺口報告
 * 原則：只在標記區塊內寫入，不改動你原本寫的文字。
 */

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Modal,
  FuzzySuggestModal,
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
  reportUseWikilinks: false, // 報告內用 [[連結]] 會在圖譜產生連線；預設關閉
  linkRelatedNotes: true, // 筆記之間也自動互連
  relatedMinShared: 2, // 至少共用幾個概念才算相關（標題被提到則不受限）
  relatedMax: 5, // 每篇筆記最多列出幾篇相關筆記
  aliasSuggestions: true, // 找出可能的同義詞，放進待確認清單
  aliasPendingPath: "同義詞待確認.md",
  rejectedAliases: [], // 被你拒絕過的候選（概念路徑|詞），不會再問
  pendingSignature: "", // 上次提醒過的待確認清單，避免重複提醒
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

function applyAutoBlock(text, conceptLines, noteLines) {
  const notes = noteLines || [];
  if (!conceptLines.length && !notes.length) {
    return replaceBlock(text, AUTO_START, AUTO_END, null);
  }
  const parts = [];
  if (conceptLines.length) parts.push("## 相關概念（自動）\n" + conceptLines.join(" "));
  if (notes.length) parts.push("## 相關筆記（自動）\n" + notes.join(" "));
  return replaceBlock(text, AUTO_START, AUTO_END, parts.join("\n\n"));
}

// entries: [{ path, name, hits:Set, hay }]；回傳第 i 篇的相關筆記路徑（分數高到低）
// 相關 = 共用的概念數 >= minShared，或這篇內文提到了對方的標題（標題至少 3 個字）
function pickRelatedNotes(entries, i, opts) {
  const me = entries[i];
  const minShared = Math.max(1, Number(opts.minShared) || 1);
  const scored = [];
  for (let j = 0; j < entries.length; j++) {
    if (j === i) continue;
    const other = entries[j];
    let shared = 0;
    for (const p of me.hits) if (other.hits.has(p)) shared++;
    const titleMentioned =
      other.name.length >= 3 && containsTerm(me.hay, other.name.toLowerCase());
    if (titleMentioned || shared >= minShared) {
      scored.push({ path: other.path, score: shared + (titleMentioned ? 100 : 0) });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, Math.max(0, Number(opts.max) || 0)).map((x) => x.path);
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

/* ----------------------- 同義詞（別名）候選 ----------------------- */

const ALIAS_TRIGGER =
  "(?:又稱|亦稱|也稱|又名|簡稱|縮寫為?|俗稱|英文名稱為?|英文為|英文是|全名為|全名是|全名)";

function cleanCandidate(s) {
  return String(s)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[「『"“'‘]+/, "")
    .replace(/[」』"”'’。，,；;：:]+$/, "")
    .trim();
}

// 不像「詞」的候選（太短、太長、整句說明、純符號）
function badAliasShape(t) {
  if (t.length < 2) return true;
  if (!/[A-Za-z\u3400-\u9fff]/.test(t)) return true;
  if (/[，,；;。！？!?\n\r]/.test(t)) return true;
  if (/^(?:指|如|例如|例|包括|含|比如|即|亦|又|詳見|見|參考|參照|圖|表|或|及|與|和)/.test(t)) return true;
  if (/[\u3400-\u9fff]/.test(t)) return t.length > 12;
  return t.length > 40 || t.split(/\s+/).length > 5;
}

function editDistanceAtMost1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++diff > 1) return false;
    if (a.length === b.length) {
      i++;
      j++;
    } else if (a.length > b.length) i++;
    else j++;
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}

const WORD_CHARS = /^[\u3400-\u9fffA-Za-z0-9]+$/;

// 找出和 term 只差 1～maxMis 個字的同長度詞，且前半或後半完全相同
function similarWindows(plain, term, maxMis) {
  const out = new Set();
  const L = term.length;
  const half = Math.ceil(L / 2);
  for (let i = 0; i + L <= plain.length; i++) {
    let mis = 0;
    for (let k = 0; k < L; k++) {
      if (plain[i + k] !== term[k] && ++mis > maxMis) break;
    }
    if (mis < 1 || mis > maxMis) continue;
    const w = plain.substr(i, L);
    if (w.slice(0, half) !== term.slice(0, half) && w.slice(L - half) !== term.slice(L - half)) continue;
    if (WORD_CHARS.test(w)) out.add(w);
  }
  return out;
}

function shortHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// concepts: [{ path, name, terms }]；entries: [{ path, plain, hay, hits:Set }]
// 回傳「接受後會多連到筆記」的候選，依可信度排序
function suggestAliases(entries, concepts, opts) {
  const o = opts || {};
  const rejected = o.rejected || new Set();

  const termOwner = new Map();
  for (const c of concepts) {
    for (const t of c.terms) {
      const k = String(t).toLowerCase();
      if (!termOwner.has(k)) termOwner.set(k, c);
    }
  }

  const found = new Map();
  const add = (c, raw, source, rank, notePath) => {
    const term = cleanCandidate(raw);
    if (badAliasShape(term)) return;
    const key = term.toLowerCase();
    if (termOwner.has(key)) return;
    const id = c.path + "|" + key;
    if (rejected.has(id)) return;
    let cand = found.get(id);
    if (!cand) {
      cand = { id, term, key, conceptPath: c.path, conceptName: c.name, source, rank };
      found.set(id, cand);
    } else if (rank < cand.rank) {
      cand.source = source;
      cand.rank = rank;
    }
  };

  // 線索一：你自己寫過的對應（又稱、簡稱、括號）
  const pats = [];
  for (const c of concepts) {
    for (const t of c.terms) {
      const tl = String(t).toLowerCase();
      if (tl.length < 2) continue;
      const e = escapeRe(String(t));
      pats.push({
        c,
        tl,
        said: new RegExp(
          e + "[，,、]?\\s*" + ALIAS_TRIGGER + "[：:]?\\s*[「『\"“]?([^，,。；;\\n」』\"”（）()]{2,20})",
          "gi"
        ),
        paren: new RegExp(e + "\\s*[（(]\\s*([^（）()\\n]{2,40}?)\\s*[）)]", "gi"),
      });
    }
  }
  const engParen = /(?:^|[^A-Za-z-])([A-Za-z][A-Za-z-]*(?: [A-Za-z][A-Za-z-]*)?)\s*[（(]\s*([^（）()\n]{2,30}?)\s*[）)]/gm;
  for (const e of entries) {
    const low = e.plain.toLowerCase();
    for (const p of pats) {
      if (!low.includes(p.tl)) continue;
      for (const m of e.plain.matchAll(p.said)) add(p.c, m[1], "又稱／簡稱", 0, e.path);
      for (const m of e.plain.matchAll(p.paren)) add(p.c, m[1], "括號", 1, e.path);
    }
    for (const m of e.plain.matchAll(engParen)) {
      const owner = termOwner.get(m[2].trim().toLowerCase());
      if (owner) add(owner, m[1], "括號", 1, e.path);
    }
  }

  // 線索二：長得很像的詞（只差一兩個字、英文只差一個字母）
  const totalChars = entries.reduce((n, e) => n + e.plain.length, 0);
  if (totalChars <= (o.maxChars || 1500000)) {
    for (const c of concepts) {
      for (const t of c.terms) {
        const term = String(t);
        const ascii = /^[\x00-\x7f]+$/.test(term);
        const tl = term.toLowerCase();
        for (const e of entries) {
          if (ascii) {
            if (tl.length < 5) continue;
            for (const tok of new Set(e.hay.match(/[a-z][a-z'-]{3,}/g) || [])) {
              if (tok !== tl && editDistanceAtMost1(tok, tl)) add(c, tok, "字形相近", 2, e.path);
            }
          } else if (term.length >= 4 && /[\u3400-\u9fff]/.test(term)) {
            for (const w of similarWindows(e.plain, term, term.length >= 6 ? 2 : 1)) {
              add(c, w, "字形相近", 2, e.path);
            }
          }
        }
      }
    }
  }

  // 只保留「接受後真的會多連到筆記」的候選
  const out = [];
  for (const cand of found.values()) {
    let mentions = 0;
    let newLinks = 0;
    for (const e of entries) {
      if (containsTerm(e.hay, cand.key)) {
        mentions++;
        if (!e.hits.has(cand.conceptPath)) newLinks++;
      }
    }
    if (newLinks === 0) continue;
    out.push(Object.assign({}, cand, { mentions, newLinks }));
  }
  out.sort(
    (a, b) => a.rank - b.rank || b.newLinks - a.newLinks || a.term.localeCompare(b.term)
  );
  return out.slice(0, Math.max(1, Number(o.max) || 30));
}

function validateAlias(term, concepts, targetPath) {
  if (cleanCandidate(term).length < 2) return { ok: false, reason: "至少要 2 個字" };
  const k = term.toLowerCase();
  for (const c of concepts) {
    for (const t of c.terms) {
      if (String(t).toLowerCase() !== k) continue;
      return {
        ok: false,
        reason:
          c.path === targetPath
            ? "「" + term + "」已經是這個概念的名稱或別名"
            : "「" + term + "」已經是概念「" + c.name + "」的名稱或別名",
      };
    }
  }
  return { ok: true };
}

function buildPendingNote(cands, now) {
  const lines = [
    "# 同義詞待確認",
    "",
    "> 由「綜合型學科複習系統」自動產生，每次更新會覆寫此檔。",
    "> 每一條請在「接受」或「拒絕」其中一個方框打勾，下次更新時處理；沒打勾的會保留。",
    "> 更新時間：" + formatNow(now),
    "",
  ];
  if (!cands.length) {
    lines.push("目前沒有待確認的同義詞。", "");
    return lines.join("\n");
  }
  lines.push("共 " + cands.length + " 條待確認。", "");
  for (const c of cands) {
    lines.push(
      "- " +
        c.term +
        " → " +
        c.conceptName +
        "　（來源：" +
        c.source +
        "｜出現在 " +
        c.mentions +
        " 篇｜接受後多連 " +
        c.newLinks +
        " 篇） %%ALIAS|" +
        encodeURIComponent(c.conceptPath) +
        "|" +
        encodeURIComponent(c.term) +
        "%%",
      "  - [ ] 接受",
      "  - [ ] 拒絕",
      ""
    );
  }
  return lines.join("\n");
}

// 同時打勾接受與拒絕時，以拒絕為準
function parsePendingNote(text) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/%%ALIAS\|((?:[^|%]|%(?!%))+)\|((?:[^|%]|%(?!%))+)%%/);
    if (head) {
      try {
        cur = {
          conceptPath: decodeURIComponent(head[1]),
          term: decodeURIComponent(head[2]),
          accept: false,
          reject: false,
        };
        out.push(cur);
      } catch (e) {
        cur = null;
      }
      continue;
    }
    if (!cur) continue;
    const box = line.match(/^\s*[-*]\s+\[([^\]])\]\s*(接受|拒絕)/);
    if (box && box[1].toLowerCase() === "x") {
      if (box[2] === "接受") cur.accept = true;
      else cur.reject = true;
    }
  }
  return out.map((d) => ({
    conceptPath: d.conceptPath,
    term: d.term,
    status: d.reject ? "reject" : d.accept ? "accept" : "pending",
  }));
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

class ConceptSuggestModal extends FuzzySuggestModal {
  constructor(app, items, onChoose) {
    super(app);
    this.items = items;
    this.onChoose = onChoose;
    this.setPlaceholder("這個詞要歸入哪個概念？");
  }

  getItems() {
    return this.items;
  }

  getItemText(item) {
    return item.name;
  }

  onChooseItem(item) {
    this.onChoose(item);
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

    new Setting(containerEl)
      .setName("報告內使用 [[連結]]")
      .setDesc("開啟後報告會連到每個概念，圖譜上會多出一個連到所有概念的中心點；預設關閉，改用不影響圖譜的連結")
      .addToggle((t) =>
        t.setValue(s.reportUseWikilinks).onChange(async (v) => {
          s.reportUseWikilinks = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("筆記之間自動互連")
      .setDesc("在筆記最後列出共用概念的其他筆記，或內文提到其標題的筆記")
      .addToggle((t) =>
        t.setValue(s.linkRelatedNotes).onChange(async (v) => {
          s.linkRelatedNotes = v;
          await this.plugin.saveSettings();
        })
      );
    this.numberSetting(containerEl, "relatedMinShared", "相關筆記門檻：共用概念數", "至少共用幾個概念才互連；數字越小連線越多、圖譜越密");
    this.numberSetting(containerEl, "relatedMax", "每篇最多相關筆記數", "避免單篇筆記連到太多其他筆記");

    new Setting(containerEl)
      .setName("同義詞建議")
      .setDesc("找出可能的同義詞，放進「同義詞待確認」，由你接受或拒絕")
      .addToggle((t) =>
        t.setValue(s.aliasSuggestions).onChange(async (v) => {
          s.aliasSuggestions = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("同義詞待確認筆記路徑")
      .addText((t) =>
        t.setValue(s.aliasPendingPath).onChange(async (v) => {
          s.aliasPendingPath = v.trim() || DEFAULT_SETTINGS.aliasPendingPath;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("清除已拒絕的同義詞紀錄")
      .setDesc("清除後，被你拒絕過的候選可能再次出現")
      .addButton((b) =>
        b.setButtonText("清除").onClick(async () => {
          s.rejectedAliases = [];
          await this.plugin.saveSettings();
          new Notice("已清除拒絕紀錄");
        })
      );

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
    this.addCommand({
      id: "set-concept-alias",
      name: "將選取文字設為概念別名",
      editorCallback: (editor) => this.aliasFromSelection(editor.getSelection()),
    });
    this.addCommand({
      id: "open-alias-pending",
      name: "開啟同義詞待確認",
      callback: () => this.openAliasPending(),
    });
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const sel = editor.getSelection();
        if (!sel || sel.trim().length < 2 || sel.length > 30) return;
        menu.addItem((item) =>
          item
            .setTitle("設為概念別名")
            .setIcon("link")
            .onClick(() => this.aliasFromSelection(sel))
        );
      })
    );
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
    const r = await this.refreshAll(false);
    if (!r) return;
    const msgs = [];
    if (r.changed > 0) msgs.push(r.changed + " 篇筆記的相關連結已更新");
    if (r.accepted > 0) msgs.push("已加入 " + r.accepted + " 個別名");
    if (r.pendingSig !== this.settings.pendingSignature) {
      this.settings.pendingSignature = r.pendingSig;
      await this.saveSettings();
      if (r.pending > 0) msgs.push("有 " + r.pending + " 個同義詞待確認");
    }
    if (msgs.length) new Notice("自動更新：" + msgs.join("；"));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.rejectedAliases = Array.from(this.settings.rejectedAliases || []);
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
    const pending = normalizePath(this.settings.aliasPendingPath);
    return this.app.vault
      .getMarkdownFiles()
      .filter(
        (f) =>
          !f.path.startsWith(prefix) &&
          f.path !== report &&
          f.path !== pending &&
          !f.path.startsWith(".obsidian/")
      )
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async loadConcepts() {
    const out = [];
    for (const f of this.getConceptFiles()) {
      const text = await this.app.vault.cachedRead(f);
      const fm = readFrontmatter(text, parseYaml);
      out.push({
        file: f,
        path: f.path,
        name: f.basename,
        terms: unique([f.basename, ...toList(fm.aliases)]),
        defChars: definitionChars(text),
        text,
      });
    }
    return out;
  }

  async addAliasToConcept(file, term) {
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const list = toList(fm.aliases);
      if (!list.some((a) => a.toLowerCase() === term.toLowerCase())) list.push(term);
      fm.aliases = list;
    });
  }

  // 第 1 層：選取一個詞，指定它是哪個概念的別名
  async aliasFromSelection(selection) {
    const term = cleanCandidate(selection || "");
    if (term.length < 2 || term.length > 30) {
      new Notice("請先選取 2～30 個字的詞");
      return;
    }
    const concepts = await this.loadConcepts();
    if (!concepts.length) {
      new Notice("還沒有概念筆記");
      return;
    }
    new ConceptSuggestModal(this.app, concepts, async (c) => {
      const check = validateAlias(term, concepts, c.path);
      if (!check.ok) {
        new Notice(check.reason);
        return;
      }
      await this.addAliasToConcept(c.file, term);
      new Notice("已將「" + term + "」設為「" + c.name + "」的別名");
      await this.refreshAll(false);
    }).open();
  }

  async openAliasPending() {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(this.settings.aliasPendingPath));
    if (file instanceof TFile) await this.openReport(file);
    else new Notice("目前沒有待確認的同義詞");
  }

  // 第 2 層：處理你在待確認清單上的勾選
  async processPendingDecisions() {
    const result = { accepted: 0, rejected: 0 };
    const file = this.app.vault.getAbstractFileByPath(normalizePath(this.settings.aliasPendingPath));
    if (!(file instanceof TFile)) return result;
    const decisions = parsePendingNote(await this.app.vault.cachedRead(file)).filter(
      (d) => d.status !== "pending"
    );
    if (!decisions.length) return result;

    const concepts = await this.loadConcepts();
    const byPath = new Map(concepts.map((c) => [c.path, c]));
    for (const d of decisions) {
      if (d.status === "reject") {
        const key = d.conceptPath + "|" + d.term.toLowerCase();
        if (!this.settings.rejectedAliases.includes(key)) this.settings.rejectedAliases.push(key);
        result.rejected++;
        continue;
      }
      const c = byPath.get(d.conceptPath);
      if (!c || !validateAlias(d.term, concepts, c.path).ok) continue;
      await this.addAliasToConcept(c.file, d.term);
      c.terms.push(d.term);
      result.accepted++;
    }
    await this.saveSettings();
    return result;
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

  /* ---------- 缺口報告：永遠只有一個檔案 ---------- */

  async writeReport(reportPath, report) {
    const { vault } = this.app;
    const stamp = (t) => t.replace(/^> 更新時間：.*$/m, "");
    const existing = vault.getAbstractFileByPath(reportPath);
    if (existing instanceof TFile) {
      // 內容（不含時間）沒變就不寫入，避免雲端同步產生衝突副本
      if (stamp(await vault.cachedRead(existing)) !== stamp(report)) {
        await vault.modify(existing, report);
      }
      return existing;
    }
    const slash = reportPath.lastIndexOf("/");
    if (slash > 0) await this.ensureFolder(reportPath.slice(0, slash));
    try {
      return await vault.create(reportPath, report);
    } catch (e) {
      const again = vault.getAbstractFileByPath(reportPath);
      if (again instanceof TFile) {
        await vault.modify(again, report);
        return again;
      }
      throw e;
    }
  }

  async openReport(file) {
    const { workspace } = this.app;
    let target = null;
    workspace.iterateAllLeaves((leaf) => {
      if (!target && leaf.view && leaf.view.file && leaf.view.file.path === file.path) {
        target = leaf;
      }
    });
    if (target) workspace.setActiveLeaf(target, { focus: true });
    else await workspace.getLeaf(false).openFile(file);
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

    // 先處理你在待確認清單上的勾選（接受 → 寫入別名；拒絕 → 記住不再問）
    const decided = await this.processPendingDecisions();

    const concepts = await this.loadConcepts();
    if (!concepts.length) {
      if (notify) new Notice("還沒有概念筆記。請先用「新增學科筆記」建立。");
      return { changed: 0, accepted: decided.accepted, rejected: decided.rejected, pending: 0, pendingSig: "" };
    }
    const byTerm = new Map();
    for (const c of concepts) {
      for (const t of c.terms) {
        const k = t.toLowerCase();
        if (!byTerm.has(k)) byTerm.set(k, c);
      }
    }
    const sources = new Map(concepts.map((c) => [c.path, new Set()]));

    // 第一輪：每篇一般筆記提到了哪些概念
    const entries = [];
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

      for (const c of concepts) if (hits.has(c.path)) sources.get(c.path).add(f);
      const plain = stripForMatching(text);
      entries.push({
        file: f,
        path: f.path,
        name: f.basename,
        text,
        hits,
        plain,
        hay: plain.toLowerCase(),
      });
    }

    // 第二輪：寫入自動區塊（相關概念＋相關筆記）
    const byPath = new Map(entries.map((e) => [e.path, e]));
    let changed = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const conceptLines = concepts
        .filter((c) => e.hits.has(c.path))
        .map((c) => "[[" + metadataCache.fileToLinktext(c.file, e.path) + "|" + c.name + "]]");
      const noteLines = this.settings.linkRelatedNotes
        ? pickRelatedNotes(entries, i, {
            minShared: this.settings.relatedMinShared,
            max: this.settings.relatedMax,
          }).map((p) => {
            const o = byPath.get(p);
            return "[[" + metadataCache.fileToLinktext(o.file, e.path) + "|" + o.name + "]]";
          })
        : [];
      if (applyAutoBlock(e.text, conceptLines, noteLines) !== e.text) {
        await vault.process(e.file, (data) => applyAutoBlock(data, conceptLines, noteLines));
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
      item.link = this.settings.reportUseWikilinks
        ? "[[" + metadataCache.fileToLinktext(c.file, reportPath) + "|" + c.name + "]]"
        : "[" +
          c.name +
          "](obsidian://open?vault=" +
          encodeURIComponent(vault.getName()) +
          "&file=" +
          encodeURIComponent(c.path.replace(/\.md$/, "")).replace(/\(/g, "%28").replace(/\)/g, "%29") +
          ")";
      return item;
    });
    const report = buildReport(items, this.settings, new Date());

    const reportFile = await this.writeReport(reportPath, report);

    // 同義詞候選 → 待確認清單
    let pending = 0;
    let pendingSig = "";
    if (this.settings.aliasSuggestions) {
      const cands = suggestAliases(entries, concepts, {
        rejected: new Set(this.settings.rejectedAliases),
        max: 30,
      });
      pending = cands.length;
      pendingSig = cands.length ? shortHash(cands.map((c) => c.id).sort().join("\n")) : "";
      const pendingPath = normalizePath(this.settings.aliasPendingPath);
      if (cands.length || vault.getAbstractFileByPath(pendingPath) instanceof TFile) {
        await this.writeReport(pendingPath, buildPendingNote(cands, new Date()));
      }
    }

    if (notify) {
      new Notice(
        "已更新 " +
          changed +
          " 篇筆記的自動連結；缺口報告已更新" +
          (decided.accepted ? "；加入 " + decided.accepted + " 個別名" : "") +
          (pending ? "；有 " + pending + " 個同義詞待確認" : "")
      );
      await this.openReport(reportFile);
    }
    return { changed, accepted: decided.accepted, rejected: decided.rejected, pending, pendingSig };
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
  pickRelatedNotes,
  cleanCandidate,
  badAliasShape,
  suggestAliases,
  validateAlias,
  buildPendingNote,
  parsePendingNote,
  shortHash,
  applySourcesBlock,
  findMentions,
  extractWikilinks,
  definitionChars,
  classify,
  buildReport,
  conceptTemplate,
  DEFAULT_SETTINGS,
};
