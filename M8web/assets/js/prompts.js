/* ============================================================================
 * M8web · 提示词归纳
 *
 * 一张卡 = 一条概念提示词（构图、光影、质感、画风这种），带名字和备注，
 * 并且归到一个分类里。内容存在本机 IndexedDB，下次打开还在。
 *
 * 和 OC 工坊的区别：那边一条对应一个角色（要配例图），这边是纯文本，
 * 所以多了「分类」这一层 —— 分类本身也是一条记录，单独一个 store，
 * 这样新建了还没放东西的空分类也能留住。
 *
 * 两个还是一样的铁规矩：
 *   1. 用 IndexedDB，不用 localStorage。卡片会越攒越多，localStorage 那 5MB 撑不住。
 *   2. **编辑时不能整列重建**。重建会把正在输入的 textarea 换掉，光标一丢字就断了。
 *      所以只有增删和切分类才 render()，改动只更新那一条的脏标记。
 *
 * groupId 的约定：0 = 未分类。IndexedDB 的 autoIncrement 从 1 开始，
 * 所以 0 这个值不会和任何真分类撞上。
 * ==========================================================================*/

/* 界面文案走 i18n.js。它是 module，而这些功能脚本是普通脚本，拿不到 import ——
   i18n.js 因此挂了一份到 window。

   用 var 而不是 const：普通脚本共享全局作用域，const 在这里重复声明会直接报
   "Identifier 'T' has already been declared"，一个页面同时加载几个脚本就白屏。
   var 重复声明是合法的，每个文件仍然自足，不依赖加载顺序。

   宿主对象用 globalThis 取而不是直接写 window：前端测试在 Node 里跑这些脚本，
   那边没有 window，直接解引用会当场 "window is not defined"。

   i18n 没加载成功时走这里的兜底：**必须自己填占位符** —— 直接返回 fallback 的话，
   界面上会原样显示 "{h} h {m} min" 这种花括号，比换不成中文更糟。 */
var T = function (key, fallback, vars) {
  var host = typeof globalThis !== "undefined" ? globalThis : {};
  var i18n = host.M8I18n;
  if (i18n && typeof i18n.t === "function") return i18n.t(key, fallback, vars);

  var text = fallback === undefined ? key : fallback;
  if (vars && typeof text === "string") {
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k)) {
        text = text.split("{" + k + "}").join(String(vars[k]));
      }
    }
  }
  return text;
};

const M8Prompts = (() => {
  "use strict";

  /* 数据存在服务器文件里：<ComfyUI>/models/M8data/webapp/{prompts,groups}.json。
     以前用 IndexedDB，但那个挂在「源」上 —— CUI 一关源就没了，换台机器也看不见。
     原因详见 app.js 里 M8Api 那段。

     这两个名字要和后端的 KINDS 对齐（oc / prompts / groups / stickers）。 */
  const CARDS = "prompts";
  const GROUPS = "groups";
  /* 例图最长边压到这个尺寸：原图动辄几 MB，存几十张就把配额吃光了 */
  const MAX_SIDE = 1024;

  /* 筛选用的：null = 全部，0 = 未分类，其他 = 具体分类的 id */
  const FILTER_ALL = null;
  const FILTER_NONE = 0;

  /* 一页 12 张：4 列 × 3 行。列数交给 CSS，张数只认这个常量。 */
  const PAGE_SIZE = 12;

  const state = {
    query: "",
    cards: [],
    groups: [],
    filter: FILTER_ALL,
    dirty: {},
    ready: false,
    /* 0 起的页码。筛选或搜索一变就回第一页 —— 否则会停在一个空页上 */
    page: 0,
  };

  let el = {};
  /* 点了「删掉」之后等着确认的那个。确认框只是拦截，真正落库还是走 dropCard/dropGroup */
  let pendingCard = -1;
  let pendingGroup = -1;
  /* 改名弹窗回调。项目里别处没用 window.prompt —— 那个在无头浏览器里直接返回 null，
     而且样式不受控，所以这里用自己的一层弹窗。 */
  let nameOnOk = null;

  /* ------------------------------------------------------------ 存储 */

  function storeAvailable() {
    return typeof M8Api !== "undefined" && !!M8Api;
  }

  function loadCards() {
    if (!storeAvailable()) return Promise.resolve([]);
    return M8Api.list(CARDS);
  }
  function loadGroups() {
    if (!storeAvailable()) return Promise.resolve([]);
    return M8Api.list(GROUPS);
  }
  /* 存一条。返回最终的 id（拿不到就是 null）—— 调用方靠它判断有没有存上 */
  function saveCard(rec) {
    if (!storeAvailable()) return Promise.resolve(null);
    return M8Api.put(CARDS, rec).then(function (id) {
      return id === undefined ? null : id;
    }).catch(function () { return null; });
  }
  function saveGroup(rec) {
    if (!storeAvailable()) return Promise.resolve(null);
    return M8Api.put(GROUPS, rec).then(function (id) {
      return id === undefined ? null : id;
    }).catch(function () { return null; });
  }
  function dropCard(id) {
    if (!storeAvailable()) return Promise.resolve(false);
    return M8Api.del(CARDS, id).catch(function () { return false; });
  }
  function dropGroup(id) {
    if (!storeAvailable()) return Promise.resolve(false);
    return M8Api.del(GROUPS, id).catch(function () { return false; });
  }

  /* ------------------------------------------------------------ 派生（纯函数） */

  function groupOf(rec) {
    const g = rec && rec.groupId;
    return typeof g === "number" && g > 0 ? g : 0;
  }

  function countIn(cards, gid) {
    let n = 0;
    for (let i = 0; i < cards.length; i++) {
      if (groupOf(cards[i]) === gid) n++;
    }
    return n;
  }

  /* filter 传 null 就是不过滤。注意别写成「假值就不过滤」——
     0 恰好是「未分类」，那样筛未分类会失效。 */
  function filterCards(cards, filter) {
    if (filter === null || filter === undefined) return cards.slice();
    return cards.filter(function (c) { return groupOf(c) === filter; });
  }

  function groupNameOf(groups, gid) {
    for (let i = 0; i < groups.length; i++) {
      if (groups[i].id === gid) return groups[i].name || "";
    }
    return "";
  }

  /* 分类重名会让下拉框分不清，所以自动加个后缀 */
  function uniqueName(groups, base) {
    const want = String(base || T("newCategory", "新分类")).trim() || T("newCategory", "新分类");
    let name = want;
    let n = 2;
    while (groups.some(function (g) { return (g.name || "") === name; })) {
      name = want + " " + n;
      n++;
    }
    return name;
  }

  /* ------------------------------------------------------------ 小工具 */

  function setStatus(text, warn) {
    if (!el.status) return;
    el.status.textContent = text || "";
    el.status.classList.toggle("warn", !!warn);
  }

  function byId(id) { return document.getElementById(id); }

  function findCard(id) {
    for (let i = 0; i < state.cards.length; i++) {
      if (state.cards[i].id === id) return state.cards[i];
    }
    return null;
  }

  function findGroup(id) {
    for (let i = 0; i < state.groups.length; i++) {
      if (state.groups[i].id === id) return state.groups[i];
    }
    return null;
  }

  /* 例图压一下再存。超大图直接塞进 IndexedDB 会把配额吃光，
     而且卡片左边那块也就两百来像素，原尺寸没必要。 */
  function readImage(file) {
    return new Promise(function (resolve) {
      if (!file || !/^image\//.test(file.type || "")) {
        resolve("");
        return;
      }
      const fr = new FileReader();
      fr.onerror = function () { resolve(""); };
      fr.onload = function () {
        const dataUrl = String(fr.result || "");
        const im = new Image();
        im.onerror = function () { resolve(dataUrl); };
        im.onload = function () {
          const w = im.naturalWidth || 0;
          const h = im.naturalHeight || 0;
          if (!w || !h || Math.max(w, h) <= MAX_SIDE) {
            resolve(dataUrl);
            return;
          }
          const k = MAX_SIDE / Math.max(w, h);
          const cv = document.createElement("canvas");
          cv.width = Math.round(w * k);
          cv.height = Math.round(h * k);
          try {
            cv.getContext("2d").drawImage(im, 0, 0, cv.width, cv.height);
            resolve(cv.toDataURL("image/png"));
          } catch (e) {
            resolve(dataUrl);
          }
        };
        im.src = dataUrl;
      };
      fr.readAsDataURL(file);
    });
  }

  function copyText(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.top = "-1000px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand && document.execCommand("copy");
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error("copy failed"));
      } catch (e) { reject(e); }
    });
  }

  function now() { return Date.now(); }

  /* ------------------------------------------------------------ 渲染 */

  function render() {
    renderGroups();
    renderCards();
    if (el.count) {
      const n = state.cards.length;
      el.count.textContent = n ? T("pgCountLabel", "一共 {n} 张", { n: n }) : "";
    }
  }

  function chip(label, value, count, removable) {
    const box = document.createElement("span");
    box.className = "pg-chip" + (state.filter === value ? " is-on" : "");

    const b = document.createElement("button");
    b.type = "button";
    b.className = "pg-chip-btn";
    const t = document.createElement("span");
    t.textContent = label;
    const num = document.createElement("em");
    num.className = "pg-chip-num";
    num.textContent = String(count);
    b.appendChild(t);
    b.appendChild(num);
    b.addEventListener("click", function () {
      state.filter = value;
      /* 换了筛选范围就回第一页，不然可能停在一个已经不存在的页上 */
      state.page = 0;
      render();
    });
    box.appendChild(b);

    if (removable) {
      const x = document.createElement("button");
      x.type = "button";
      x.className = "pg-chip-x";
      x.title = T("pgDeleteGroupTip", "删掉这个分类（里面的卡片会变成未分类）");
      x.textContent = "×";
      x.addEventListener("click", function (ev) {
        ev.stopPropagation();
        askDeleteGroup(value, label);
      });
      box.appendChild(x);
    }
    return box;
  }

  function renderGroups() {
    if (!el.groups) return;
    el.groups.innerHTML = "";

    el.groups.appendChild(chip(T("pgFilterAll", "全部"), FILTER_ALL, state.cards.length, false));
    state.groups.forEach(function (g) {
      const c = chip(g.name || T("pgUntitled", "未命名"), g.id, countIn(state.cards, g.id), true);
      /* 双击分类名就地改名 */
      const btn = c.querySelector(".pg-chip-btn");
      if (btn) {
        btn.title = T("pgChipTip", "点一下筛选，双击改名字");
        btn.addEventListener("dblclick", function (ev) {
          ev.stopPropagation();
          askRenameGroup(g.id);
        });
      }
      el.groups.appendChild(c);
    });
    el.groups.appendChild(chip(T("pgFilterNone", "未分类"), FILTER_NONE, countIn(state.cards, FILTER_NONE), false));

    const add = document.createElement("button");
    add.type = "button";
    add.className = "pg-add";
    add.id = "pgAddGroup";
    add.textContent = T("pgAddGroup", "＋ 新建分类");
    add.addEventListener("click", newGroup);
    el.groups.appendChild(add);
  }

  // 一个词能不能在这条卡上找到：名称、提示词正文、备注三处都算。
  // 多个词之间是 AND —— 「红发 校服」要两样都在才留下，不是任意一个命中。
  // 空串直接放行：搜索框清空时必须回到全量，不能变成「筛掉所有」。
  function matchQuery(rec, query) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = [rec.name, rec.text, rec.note]
      .map(function (v) { return String(v || "").toLowerCase(); })
      .join("\n");
    return words.every(function (w) { return hay.indexOf(w) !== -1; });
  }

  // 分类过滤之后再叠一层检索：两个条件是「并且」，不是「或者」——
  // 停在某个分类里搜，期望的是「这个分类里匹配的」，不是「分类里的全部加别处匹配的」。
  function searchCards(cards, filter, query) {
    return filterCards(cards, filter).filter(function (c) {
      return matchQuery(c, query);
    });
  }

  function renderCards() {
    if (!el.list) return;
    el.list.innerHTML = "";
    const list = searchCards(state.cards, state.filter, state.query);
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    /* 删卡或换筛选之后总数会变少，页码可能已经越界 —— 切之前先夹回来 */
    if (state.page > pages - 1) state.page = pages - 1;
    if (state.page < 0) state.page = 0;
    const start = state.page * PAGE_SIZE;
    const slice = list.slice(start, start + PAGE_SIZE);

    if (!list.length) {
      if (el.empty) el.empty.classList.remove("is-hidden");
    } else if (el.empty) {
      el.empty.classList.add("is-hidden");
    }
    slice.forEach(function (rec) { el.list.appendChild(buildCard(rec)); });
    renderPager(list.length, pages);
  }

  /* 分页条上下一组：同一个函数把同一份状态画到两个挂载点，两边的页码和禁用态
     因此天然一致，不用手工同步。只有一页时也画 —— 「第 1 / 1 页」比一条空着
     更像话，两侧按钮置灰就行。按钮上放 data-page 走委派，不复制两套 id 和事件。 */
  function pagerHosts() {
    return [el.pagerTop, el.pagerBottom];
  }

  function renderPager(total, pages) {
    const hosts = pagerHosts();
    if (!hosts[0] && !hosts[1]) return;
    const safePages = Math.max(1, pages || 1);
    const label = T("pagerLabel", "第 {page} / {pages} 页", {
      page: state.page + 1,
      pages: safePages,
    });
    hosts.forEach(function (host) {
      if (!host) return;
      host.innerHTML = "";
      const bar = document.createElement("div");
      bar.className = "pg-pager";

      const prev = document.createElement("button");
      prev.type = "button";
      prev.className = "ghost-btn";
      prev.dataset.page = "prev";
      prev.textContent = T("pagerPrev", "上一页");
      prev.disabled = state.page <= 0;

      const mid = document.createElement("span");
      mid.className = "pg-pager-label";
      mid.textContent = label;

      const next = document.createElement("button");
      next.type = "button";
      next.className = "ghost-btn";
      next.dataset.page = "next";
      next.textContent = T("pagerNext", "下一页");
      next.disabled = state.page >= safePages - 1;

      bar.appendChild(prev);
      bar.appendChild(mid);
      bar.appendChild(next);
      host.appendChild(bar);
    });
  }

  function goPage(delta) {
    state.page += delta;
    /* 越界的部分由 renderCards 夹；这里不用再算一遍 */
    renderCards();
    if (el.list && el.list.scrollIntoView) {
      el.list.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }

  /* 左：例图。换图和去掉之后要能只重建这一块，所以单独拎出来。 */
  function buildPhoto(rec) {
    const photo = document.createElement("div");
    photo.className = "pg-photo";
    photo.title = T("pgPhotoTip", "点一下传例图");

    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    input.style.display = "none";
    input.addEventListener("change", function () {
      const f = input.files && input.files[0];
      input.value = "";
      if (f) setPhoto(rec.id, f);
    });
    photo.appendChild(input);

    if (rec.image) {
      const im = document.createElement("img");
      im.src = rec.image;
      im.alt = T("pgPhotoAlt", "{name} 的例图", { name: rec.name || T("pgThisCard", "这张卡") });
      photo.appendChild(im);

      const tools = document.createElement("div");
      tools.className = "pg-photo-tools";

      const swap = document.createElement("button");
      swap.type = "button";
      swap.textContent = T("changeImage", "换一张图");
      swap.addEventListener("click", function (ev) {
        ev.stopPropagation();
        input.click();
      });

      const wipe = document.createElement("button");
      wipe.type = "button";
      wipe.textContent = T("pgWipePhoto", "去掉");
      wipe.addEventListener("click", function (ev) {
        ev.stopPropagation();
        rec.image = "";
        rec.updatedAt = now();
        saveCard(rec).then(function () {
          refreshRowMedia(rec.id);
          setStatus(T("pgPhotoRemoved", "例图去掉了。"));
        });
      });

      tools.appendChild(swap);
      tools.appendChild(wipe);
      photo.appendChild(tools);
    } else {
      const hint = document.createElement("div");
      hint.className = "pg-photo-hint";
      const plus = document.createElement("span");
      plus.className = "plus";
      plus.textContent = "+";
      const label = document.createElement("span");
      label.textContent = T("pgUploadPhoto", "传一张效果图");
      hint.appendChild(plus);
      hint.appendChild(label);
      photo.appendChild(hint);
    }

    photo.addEventListener("click", function () { input.click(); });
    return photo;
  }

  function buildCard(rec) {
    const row = document.createElement("div");
    row.className = "pg-row" + (state.dirty[rec.id] ? " dirty" : "");
    row.dataset.id = String(rec.id);

    /* --- 左：例图 --- */
    row.appendChild(buildPhoto(rec));

    /* --- 右：名字、分类、提示词、备注、按钮 --- */
    const wrapper = document.createElement("div");
    wrapper.className = "pg-body";

    const head = document.createElement("div");
    head.className = "pg-row-head";

    const name = document.createElement("input");
    name.className = "pg-name";
    name.type = "text";
    name.value = rec.name || "";
    name.placeholder = T("pgCardNamePlaceholder", '给这张卡起个名字，比如「仰拍构图」');
    name.addEventListener("input", function () { touch(rec.id, { name: name.value }); });
    head.appendChild(name);

    const sel = document.createElement("select");
    sel.className = "pg-group";
    const blank = document.createElement("option");
    blank.value = "0";
    blank.textContent = T("pgFilterNone", "未分类");
    sel.appendChild(blank);
    state.groups.forEach(function (g) {
      const o = document.createElement("option");
      o.value = String(g.id);
      o.textContent = g.name || T("pgUntitled", "未命名");
      sel.appendChild(o);
    });
    sel.value = String(groupOf(rec));
    sel.title = T("pgGroupSelectTip", "把这张卡存进哪个分类");
    sel.addEventListener("change", function () {
      touch(rec.id, { groupId: Number(sel.value) || 0 });
    });
    head.appendChild(sel);
    wrapper.appendChild(head);

    /* --- 提示词 --- */
    const ta = document.createElement("textarea");
    ta.className = "pg-text";
    ta.value = rec.text || "";
    ta.placeholder = T("pgTextPlaceholder", "概念提示词写在这里，比如：from below, low angle, looking up, dramatic perspective");
    ta.spellcheck = false;
    ta.addEventListener("input", function () { touch(rec.id, { text: ta.value }); });
    wrapper.appendChild(ta);

    /* --- 备注 --- */
    const note = document.createElement("textarea");
    note.className = "pg-note";
    note.rows = 2;
    note.value = rec.note || "";
    note.placeholder = T("pgNotePlaceholder", "备注（可选）：什么时候用、权重给多少、和哪些词冲突");
    note.addEventListener("input", function () { touch(rec.id, { note: note.value }); });
    wrapper.appendChild(note);

    /* --- 工具条 --- */
    const tools = document.createElement("div");
    tools.className = "pg-tools";

    /* 看详情：只读摊开的一屏。长提示词在卡片里挤成小框看不全，这里给足地方 */
    const more = document.createElement("button");
    more.type = "button";
    more.textContent = T("detailOpen", "详情");
    more.dataset.act = "detail";
    more.addEventListener("click", function () { openDetail(rec.id); });

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "primary";
    copy.textContent = T("pgCopy", "复制提示词");
    copy.addEventListener("click", function () { copyOne(rec.id); });

    const cp = document.createElement("button");
    cp.type = "button";
    cp.textContent = T("pgCopyWithName", "连名字一起复制");
    cp.addEventListener("click", function () { copyOne(rec.id, true); });

    const save = document.createElement("button");
    save.type = "button";
    save.textContent = T("pgSave", "保存");
    save.addEventListener("click", function () { saveOne(rec.id); });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "danger";
    del.textContent = T("deleteConfirm", "确认删除");
    /* 不直接删：先弹确认。一条里可能攒了几百个字的提示词，误点一下就没了 */
    del.addEventListener("click", function () { askDeleteCard(rec.id); });

    const st = document.createElement("span");
    st.className = "pg-state";
    st.textContent = state.dirty[rec.id] ? T("pgDirty", "有改动没保存") : T("pgSaved", "已保存");

    tools.appendChild(more);
    tools.appendChild(copy);
    tools.appendChild(cp);
    tools.appendChild(save);
    tools.appendChild(del);
    tools.appendChild(st);
    wrapper.appendChild(tools);
    row.appendChild(wrapper);

    return row;
  }

  /* 换图只动这一条的图片区，不重建整列 —— 免得把隔壁正在输入的内容打断 */
  function refreshRowMedia(id) {
    const rec = findCard(id);
    if (!rec || !el.list || !el.list.querySelector) return;
    const row = el.list.querySelector('[data-id="' + id + '"]');
    if (!row) return;
    const old = row.querySelector(".pg-photo");
    if (!old) return;
    row.replaceChild(buildPhoto(rec), old);
  }

  function setPhoto(id, file) {
    const rec = findCard(id);
    if (!rec) return;
    setStatus(T("pgReadingImage", "正在读图…"));
    readImage(file).then(function (dataUrl) {
      if (!dataUrl) {
        setStatus(T("pgImageUnreadable", "这张图读不出来。"), true);
        return;
      }
      rec.image = dataUrl;
      rec.updatedAt = now();
      /* 图直接落盘，不标脏 —— 它不像文字那样能随手重打，丢了就没了。
         所以保存按钮管不着它，传上来即生效。 */
      return saveCard(rec).then(function () {
        markDirty(id, false);
        refreshRowMedia(id);
        setStatus(T("pgPhotoSwapped", "例图换好了。"));
      });
    });
  }

  /* 只更新那一条的脏标记，不重建整列 ——
     重建会把正在输入的 textarea 换掉，光标一丢字就断了 */
  function markDirty(id, on) {
    state.dirty[id] = !!on;
    if (!el.list) return;
    const row = el.list.querySelector ? el.list.querySelector('[data-id="' + id + '"]') : null;
    if (!row) return;
    row.classList.toggle("dirty", !!on);
    const st = row.querySelector ? row.querySelector(".pg-state") : null;
    if (st) st.textContent = on ? T("pgDirty", "有改动没保存") : T("pgSaved", "已保存");
  }

  /* ------------------------------------------------------------ 交互 */

  function touch(id, patch) {
    const rec = findCard(id);
    if (!rec) return;
    Object.keys(patch).forEach(function (k) { rec[k] = patch[k]; });
    rec.updatedAt = now();
    markDirty(id, true);
  }

  /* ------------------------------------------------------------ 看详情 */

  /* 只读摊开：整段提示词、分类、备注、例图全给出来，卡片里改，这里只看。
     和新建面板一样是非模态 —— 无遮罩、不锁滚动、点外面不关，Esc 才关。 */
  function fmtTime(ts) {
    if (!ts) return "—";
    try {
      return new Date(ts).toLocaleString();
    } catch (e) {
      return "—";
    }
  }

  /* 详情里显示分类名：没归类就写「未分类」，别留空白格 */
  function detailGroupName(rec) {
    return groupNameOf(state.groups, rec && rec.groupId) || T("pgFilterNone", "未分类");
  }

  function openDetail(id) {
    const rec = findCard(id);
    if (!rec || !el.detail) return;
    state.detailId = id;
    if (el.detailName) el.detailName.textContent = rec.name || T("detailUntitled", "（还没起名字）");
    if (el.detailGroup) el.detailGroup.textContent = detailGroupName(rec);
    if (el.detailPrompt) el.detailPrompt.textContent = rec.text || T("detailEmpty", "还没写内容");
    if (el.detailNote) el.detailNote.textContent = rec.note || T("detailEmpty", "还没写内容");
    if (el.detailTime) el.detailTime.textContent = fmtTime(rec.updatedAt || rec.at);
    if (el.detailImg && el.detailMedia) {
      if (rec.image) {
        el.detailImg.src = rec.image;
        el.detailMedia.classList.remove("is-hidden");
      } else {
        el.detailImg.removeAttribute("src");
        el.detailMedia.classList.add("is-hidden");
      }
    }
    el.detail.classList.remove("is-hidden");
    if (el.detailClose) el.detailClose.focus();
  }

  function closeDetail() {
    const id = state.detailId;
    state.detailId = null;
    if (!el.detail) return;
    el.detail.classList.add("is-hidden");
    /* 焦点回到刚看的那条：键盘用户不会因为关了面板就丢位置 */
    const host = el.list || el.cards;
    if (!id || !host || !host.querySelector) return;
    const row = host.querySelector('[data-id="' + id + '"]');
    const btn = row && row.querySelector ? row.querySelector('[data-act="detail"]') : null;
    if (btn) btn.focus();
  }

  function copyDetail() {
    const rec = findCard(state.detailId);
    if (rec) copyOne(rec.id);
  }

  function saveOne(id) {
    const rec = findCard(id);
    if (!rec) return;
    saveCard(rec).then(function () {
      markDirty(id, false);
      setStatus(T("pgSaved", "已保存"));
      /* 分类归属或者名字可能变了，计数和筛选条要跟着更新 */
      renderGroups();
    });
  }

  function copyOne(id, withName) {
    const rec = findCard(id);
    if (!rec) return;
    const text = String(rec.text || "");
    if (!text.trim()) {
      setStatus(T("pgNoPrompt", "这张卡还没写提示词。"), true);
      return;
    }
    const payload = withName && rec.name ? rec.name + "\n" + text : text;
    copyText(payload)
      .then(function () { setStatus(withName ? T("pgCopiedWithName", "连名字一起复制好了。") : T("copied", "复制好了。")); })
      .catch(function () { setStatus(T("copyFailed", "复制没成功，手动选一下吧。"), true); });
  }

  /* 新建面板里那只还没落库的例图，存成 dataURL —— 和 rec.image 同一个形状，
     保存时原样塞进卡片里就行，不另造第二套存储。 */
  let draftImage = "";

  function showPhotoError(text) {
    if (el.newErr) el.newErr.textContent = text || "";
  }

  /* 空态 / 预览 / 「换一张|移除」三者互斥，统一在这里切 */
  function renderDraftPhoto() {
    const has = !!draftImage;
    if (el.newPreview) {
      if (has) el.newPreview.src = draftImage;
      el.newPreview.classList.toggle("is-hidden", !has);
    }
    if (el.newDropEmpty) el.newDropEmpty.classList.toggle("is-hidden", has);
    if (el.newTools) el.newTools.classList.toggle("is-hidden", !has);
    if (el.newDrop) el.newDrop.classList.toggle("has-image", has);
  }

  /* 点选和拖拽都走这里。非图片当场挡下并说清楚，不能静默失败 */
  function pickDraftPhoto(file) {
    if (!file) return;
    if (!/^image\//.test(String(file.type || ""))) {
      showPhotoError(T("imgNotImage", "这不是图片文件；换一张 PNG / JPG / WEBP / GIF 试试"));
      return;
    }
    showPhotoError("");
    setStatus(T("pgReadingImage", "正在读图…"));
    readImage(file).then(function (dataUrl) {
      if (!dataUrl) {
        setStatus("");
        showPhotoError(T("pgImageUnreadable", "这张图读不出来。"));
        return;
      }
      draftImage = dataUrl;
      renderDraftPhoto();
      setStatus("");
    });
  }

  function clearDraftPhoto() {
    draftImage = "";
    if (el.newPhoto) el.newPhoto.value = "";
    renderDraftPhoto();
    showPhotoError("");
  }

  /* 「新建」不再当场往列表里塞一张空卡：那样得先在末尾找到它、再滚过去填。
     改成先填表 —— 非模态居中面板，页面照样能点，确认之后才落库，
     位置就是自然顺序的最后一格。 */
  function openNewCard() {
    if (!el.newPanel) return;
    fillGroupOptions();
    if (el.newName) el.newName.value = "";
    if (el.newText) el.newText.value = "";
    if (el.newNote) el.newNote.value = "";
    clearDraftPhoto();
    el.newPanel.classList.remove("is-hidden");
    if (el.newName && el.newName.focus) el.newName.focus();
  }

  /* Esc / 放弃修改 / 保存之后都走这里。面板里的东西一律不落库，
     焦点交回「新建」按钮，键盘用户下一步才有地方落。 */
  function closeNewPanel() {
    if (!el.newPanel) return;
    el.newPanel.classList.add("is-hidden");
    clearDraftPhoto();
    if (el.add && el.add.focus) el.add.focus();
  }

  /* 分类下拉每次打开重建一遍 —— 中途新建或删掉分类之后不会指向不存在的 id */
  function fillGroupOptions() {
    if (!el.newGroup) return;
    el.newGroup.innerHTML = "";
    const none = document.createElement("option");
    none.value = "0";
    none.textContent = T("pgFilterNone", "未分类");
    el.newGroup.appendChild(none);
    state.groups.forEach(function (g) {
      const o = document.createElement("option");
      o.value = String(g.id);
      o.textContent = g.name || T("newCategory", "新分类");
      el.newGroup.appendChild(o);
    });
    /* 正在筛某个分类时，新建默认落到那个分类里，省一步 */
    el.newGroup.value = String(typeof state.filter === "number" ? state.filter : 0);
  }

  function submitNewCard() {
    const name = el.newName ? String(el.newName.value).trim() : "";
    if (!name) {
      setStatus(T("pgNeedName", "先给它起个名字。"), true);
      if (el.newName && el.newName.focus) el.newName.focus();
      return;
    }
    const rec = {
      name: name,
      text: el.newText ? String(el.newText.value).trim() : "",
      note: el.newNote ? String(el.newNote.value).trim() : "",
      image: draftImage,
      groupId: el.newGroup ? Number(el.newGroup.value) || 0 : 0,
      at: now(),
      updatedAt: now(),
    };
    saveCard(rec).then(function (key) {
      if (key === null || key === undefined) {
        /* 措辞和 init 里那条保持一致 —— 同一个原因，别让用户看到两种说法 */
        setStatus(T("pgNoStorageCard", "这个浏览器不给存东西（隐身模式？），这张卡关掉就没了。"), true);
        return;
      }
      rec.id = key;
      state.cards.push(rec);
      /* 跳到最后一页，不然「加进去了」在眼皮底下看不见 */
      const list = searchCards(state.cards, state.filter, state.query);
      state.page = Math.max(0, Math.ceil(list.length / PAGE_SIZE) - 1);
      render();
      closeNewPanel();
      setStatus(T("pgCardAdded", "加进去了：{name}", { name: name }));
      if (el.list && el.list.scrollIntoView) {
        el.list.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }

  function newGroup() {
    const rec = { name: uniqueName(state.groups, T("newCategory", "新分类")), at: now() };
    saveGroup(rec).then(function (key) {
      if (key === null || key === undefined) {
        setStatus(T("pgNoStorageGroup", "这个浏览器不给存东西（隐身模式？），分类加不进去。"), true);
        return;
      }
      rec.id = key;
      state.groups.push(rec);
      /* 不切筛选。切过去的话当前这一列会突然变空（新分类里当然还没东西），
         看着像卡片丢了 —— 实测踩到过。分类条上一直看得到它，用户自己会切。 */
      render();
      setStatus(T("pgGroupAdded", "分类建好了。"));
      askRenameGroup(key, T("pgNameTitle", "这个分类叫什么？"));
    });
  }

  function askRenameGroup(gid, title) {
    const g = findGroup(gid);
    if (!g) return;
    openNameModal(title || T("pgRenameTitle", "给这个分类改个名字"), g.name || "", function (name) {
      const clean = String(name).trim();
      if (!clean || clean === g.name) return;
      g.name = clean;
      saveGroup(g).then(function () {
        render();
        setStatus(T("pgGroupRenamed", "分类改好了。"));
      });
    });
  }

  /* ------------------------------------------------------------ 改名弹窗 */

  function openNameModal(title, value, onOk) {
    if (!el.nameModal) { onOk(String(value || "")); return; }
    if (el.nameTitle) el.nameTitle.textContent = title;
    if (el.nameInput) el.nameInput.value = value || "";
    nameOnOk = onOk;
    el.nameModal.classList.remove("is-hidden");
    document.body.style.overflow = "hidden";
    if (el.nameInput && el.nameInput.focus) el.nameInput.focus();
    if (el.nameInput && el.nameInput.select) el.nameInput.select();
  }

  function closeNameModal() {
    if (!el.nameModal) return;
    el.nameModal.classList.add("is-hidden");
    document.body.style.overflow = "";
    nameOnOk = null;
  }

  function confirmName() {
    const v = el.nameInput ? String(el.nameInput.value).trim() : "";
    const fn = nameOnOk;
    closeNameModal();
    /* 空名字就当没改，别把分类弄成没名字的 */
    if (fn && v) fn(v);
  }

  /* ------------------------------------------------------------ 删除确认 */

  function openModal(title, text) {
    if (!el.delModal) return;
    if (el.delTitle) el.delTitle.textContent = title;
    if (el.delText) el.delText.textContent = text;
    el.delModal.classList.remove("is-hidden");
    document.body.style.overflow = "hidden";
  }

  function closeModal() {
    if (!el.delModal) return;
    el.delModal.classList.add("is-hidden");
    document.body.style.overflow = "";
    pendingCard = -1;
    pendingGroup = -1;
  }

  function askDeleteCard(id) {
    const rec = findCard(id);
    if (!rec) return;
    pendingCard = id;
    pendingGroup = -1;
    const name = rec.name || T("pgUntitled", "未命名");
    const n = String(rec.text || "").length;
    openModal(T("pgDelTitle", "删掉这张卡？"), T("pgDelCardBody", '「{name}」里写着 {n} 个字的提示词，删了找不回来。', { name: name, n: n }));
  }

  function askDeleteGroup(gid, label) {
    const n = countIn(state.cards, gid);
    pendingCard = -1;
    pendingGroup = gid;
    openModal(
      T("pgDelGroupTitle", "删掉这个分类？"),
      T("pgDelGroupBody", '「{name}」里现在有 {n} 张卡。分类删掉之后，那些卡会变成未分类，不会被一起删掉。', { name: label, n: n })
    );
  }

  function confirmDelete() {
    if (pendingCard >= 0) {
      const id = pendingCard;
      pendingCard = -1;
      dropCard(id).then(function () {
        state.cards = state.cards.filter(function (c) { return c.id !== id; });
        delete state.dirty[id];
        closeModal();
        render();
        setStatus(T("pgDeleted", "删掉了。"));
      });
      return;
    }
    if (pendingGroup > 0) {
      const gid = pendingGroup;
      pendingGroup = -1;
      /* 先把里面的卡摘出来，再删分类。反过来的话中途失败会留下一堆指着空分类的卡 */
      const affected = state.cards.filter(function (c) { return groupOf(c) === gid; });
      affected.forEach(function (c) { c.groupId = 0; });
      Promise.all(affected.map(function (c) { return saveCard(c); })).then(function () {
        return dropGroup(gid);
      }).then(function () {
        state.groups = state.groups.filter(function (g) { return g.id !== gid; });
        if (state.filter === gid) state.filter = FILTER_ALL;
        closeModal();
        render();
        setStatus(T("pgGroupDeleted", "分类删掉了，里面那 {n} 张卡变成未分类了。", { n: affected.length }));
      });
      return;
    }
    closeModal();
  }

  /* ------------------------------------------------------------ 备份 */

  /* 数据存在浏览器的 IndexedDB 里，而它挂在「源」（scheme + host + port）上。
     更新插件不影响它，但换成 localhost 打开、清浏览器数据、换台机器，就都看不见了。

     这一页比别处多一层：卡片归属的分类也得一起搬。搬的时候 groupId 要重新对一遍 ——
     备份里的分类 id 和现在库里的 id 没有任何关系，不管的话卡片会指向不存在的分类。 */

  function backupOut() {
    if (!state.cards.length && !state.groups.length) {
      setStatus(T("pgNothingToExport", "这里还没有东西可以导出。"), true);
      return;
    }
    const text = M8Backup.envelope("prompts", state.cards, { groups: state.groups });
    M8Backup.download(M8Backup.fileNameFor("prompts"), text);
    setStatus(T("pgExported", "导出好了：{cards} 张卡、{groups} 个分类，{size}。",
      { cards: state.cards.length, groups: state.groups.length, size: M8Backup.fmtSize(text.length) }));
  }

  /* 连点两次会叠出两个确认框：第二个盖住第一个，关掉之后第一个还杵在那儿。
     导入本来就是重活，直接挡住重入。 */
  function busyModal() {
    return !!(typeof document !== "undefined" && document.querySelector
      && document.querySelector(".modal:not(.is-hidden)"));
  }

  function backupIn() {
    if (busyModal()) return;
    M8Backup.pickFile().then(function (f) {
      if (!f) return null;
      return M8Backup.readText(f).then(function (text) {
        const obj = M8Backup.parse(text);
        if (obj.kind !== "prompts") {
          const other = M8Backup.KINDS[obj.kind];
          throw new Error(T("pgWrongBackup", '这份备份是「{other}」的，不是提示词归纳的。', { other: other ? other.title : obj.kind }));
        }
        return M8Backup.confirmImport(T("feat.prompts.name", "提示词归纳"), obj.data.length, state.cards.length)
          .then(function (mode) {
            if (!mode) return null;
            const gs = (obj.extra && obj.extra.groups) || [];
            return applyImport(obj.data, gs, mode);
          });
      });
    }).catch(function (e) {
      setStatus(e && e.message ? e.message : T("pgImportFailed", "导入失败。"), true);
    });
  }

  function applyImport(rows, backupGroups, mode) {
    if (mode === "replace") {
      const oldCards = state.cards.slice();
      const oldGroups = state.groups.slice();
      return Promise.all(oldCards.map(function (c) { return dropCard(c.id); }))
        .then(function () {
          return Promise.all(oldGroups.map(function (g) { return dropGroup(g.id); }));
        })
        .then(function () {
          /* 分类全部重建，顺手记下 旧 id -> 新 id */
          const map = {};
          return Promise.all(backupGroups.map(function (g) {
            const c = { name: g.name || T("newCategory", "新分类"), at: now() };
            return saveGroup(c).then(function (key) {
              c.id = key;
              map[g.id] = key;
              return c;
            });
          })).then(function (made) { return { map: map, groups: made }; });
        })
        .then(function (made) {
          const cards = M8Backup.remapCards(rows, made.map);
          return Promise.all(cards.map(function (c) {
            return saveCard(c).then(function (key) { c.id = key; return c; });
          })).then(function (list) {
            state.cards = list;
            state.groups = made.groups;
            state.filter = FILTER_ALL;
            state.page = 0;
            state.dirty = {};
            render();
            setStatus(T("pgReplaced", "替换完成：现在有 {cards} 张卡、{groups} 个分类。",
              { cards: list.length, groups: made.groups.length }));
          });
        });
    }

    /* 合并：分类同名的复用现有的，卡片同名的跳过 */
    const plan = M8Backup.planGroups(backupGroups, state.groups);
    return Promise.all(plan.toCreate.map(function (g) {
      const c = { name: g.name, at: now() };
      return saveGroup(c).then(function (key) {
        c.id = key;
        state.groups.push(c);
        plan.map[g.oldId] = key;
        return c;
      });
    })).then(function () {
      const remapped = M8Backup.remapCards(rows, plan.map);
      const merged = M8Backup.mergeRows(state.cards, remapped, function (x) { return x.name; });
      return Promise.all(merged.fresh.map(function (c) {
        return saveCard(c).then(function (key) {
          c.id = key;
          state.cards.push(c);
        });
      })).then(function () {
        render();
        setStatus(T("pgImported", "导入完成：新增 {cards} 张卡、{groups} 个分类，跳过同名 {skipped} 张。",
          { cards: merged.fresh.length, groups: plan.toCreate.length, skipped: merged.skipped.length }));
      });
    });
  }

  /* ------------------------------------------------------------ 入口 */

  function init() {
    el = {
      count: byId("pgCount"),
      add: byId("pgAddCard"),
      groups: byId("pgGroups"),
      list: byId("pgList"),
      search: byId("pgSearch"),
      searchClear: byId("pgSearchClear"),
      empty: byId("pgEmpty"),
      status: byId("pgStatus"),
      pagerTop: byId("pgPagerTop"),
      pagerBottom: byId("pgPagerBottom"),
      newPanel: byId("pgNewPanel"),
      newName: byId("pgNewName"),
      newText: byId("pgNewText"),
      newNote: byId("pgNewNote"),
      newGroup: byId("pgNewGroup"),
      newOk: byId("pgNewOk"),
      newCancel: byId("pgNewCancel"),
      newX: byId("pgNewX"),
      newDrop: byId("pgNewDrop"),
      newDropEmpty: byId("pgNewDropEmpty"),
      newPhoto: byId("pgNewPhoto"),
      newPreview: byId("pgNewPreview"),
      newTools: byId("pgNewTools"),
      newSwap: byId("pgNewSwap"),
      newClear: byId("pgNewClear"),
      newErr: byId("pgNewErr"),
      delModal: byId("pgDelModal"),
      delTitle: byId("pgDelTitle"),
      delText: byId("pgDelText"),
      delOk: byId("pgDelOk"),
      delCancel: byId("pgDelCancel"),
      delX: byId("pgDelX"),
      backupOut: byId("pgBackupOut"),
      backupIn: byId("pgBackupIn"),
      nameModal: byId("pgNameModal"),
      nameTitle: byId("pgNameTitle"),
      nameInput: byId("pgNameInput"),
      nameOk: byId("pgNameOk"),
      nameCancel: byId("pgNameCancel"),
      nameX: byId("pgNameX"),
      detail: byId("pgDetail"),
      detailName: byId("pgDetailName"),
      detailGroup: byId("pgDetailGroup"),
      detailPrompt: byId("pgDetailPrompt"),
      detailNote: byId("pgDetailNote"),
      detailTime: byId("pgDetailTime"),
      detailMedia: byId("pgDetailMedia"),
      detailImg: byId("pgDetailImg"),
      detailCopy: byId("pgDetailCopy"),
      detailClose: byId("pgDetailClose"),
      detailX: byId("pgDetailX"),
    };
    if (!el.list) return;
    /* 检索：input 即时过滤，Esc 或点 × 清空。不做防抖 ——
       本地数组过滤，几百条也是毫秒级，加延时反而让人觉得打字没反应 */
    function clearQuery() {
      if (el.search) el.search.value = "";
      state.query = "";
      /* 换检索词就回第一页：否则搜完可能停在一个空页上 */
      state.page = 0;
      renderCards();
      if (el.searchClear) el.searchClear.classList.add("is-hidden");
      if (el.search) el.search.focus();
    }
    if (el.search) {
      el.search.addEventListener("input", function () {
        state.query = String(el.search.value || "");
        state.page = 0;
        renderCards();
        if (el.searchClear) el.searchClear.classList.toggle("is-hidden", !state.query);
      });
      el.search.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") clearQuery();
      });
    }
    if (el.searchClear) {
      el.searchClear.classList.add("is-hidden");
      el.searchClear.addEventListener("click", clearQuery);
    }


    /* 先同步渲染一次空列，再等 IndexedDB —— 它慢或者卡住时页面不至于一直白着 */
    render();

    if (el.add) el.add.addEventListener("click", openNewCard);
    /* 上下一组共用 data-page 委派：点哪一组都是同一条 goPage，
       夹页、重绘、滚回列表起点全都只写一遍 */
    [el.pagerTop, el.pagerBottom].forEach(function (host) {
      if (!host) return;
      host.addEventListener("click", function (ev) {
        const btn = ev.target && ev.target.closest ? ev.target.closest("[data-page]") : null;
        if (!btn || btn.disabled) return;
        goPage(btn.dataset.page === "prev" ? -1 : 1);
      });
    });
    if (el.newOk) el.newOk.addEventListener("click", submitNewCard);
    if (el.newCancel) el.newCancel.addEventListener("click", closeNewPanel);
    if (el.newX) el.newX.addEventListener("click", closeNewPanel);
    /* 例图：点框选、把图拖进来、换一张、移除。三种入口最后都落到 pickDraftPhoto */
    if (el.newPhoto) {
      el.newPhoto.addEventListener("change", function () {
        pickDraftPhoto(el.newPhoto.files && el.newPhoto.files[0]);
      });
    }
    if (el.newDrop) {
      el.newDrop.addEventListener("click", function (ev) {
        /* 点在隐形的 file input 上会自己弹窗，别再来一次 */
        if (ev.target === el.newPhoto) return;
        if (el.newPhoto && el.newPhoto.click) el.newPhoto.click();
      });
      el.newDrop.addEventListener("keydown", function (ev) {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        if (el.newPhoto && el.newPhoto.click) el.newPhoto.click();
      });
      el.newDrop.addEventListener("dragover", function (ev) {
        ev.preventDefault();
        el.newDrop.classList.add("is-drop");
      });
      el.newDrop.addEventListener("dragleave", function () {
        el.newDrop.classList.remove("is-drop");
      });
      el.newDrop.addEventListener("drop", function (ev) {
        ev.preventDefault();
        el.newDrop.classList.remove("is-drop");
        const dt = ev.dataTransfer;
        if (dt && dt.files && dt.files.length) pickDraftPhoto(dt.files[0]);
      });
    }
    if (el.newSwap) {
      el.newSwap.addEventListener("click", function () {
        if (el.newPhoto && el.newPhoto.click) el.newPhoto.click();
      });
    }
    if (el.newClear) el.newClear.addEventListener("click", clearDraftPhoto);
    if (el.newPanel) {
      el.newPanel.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") { closeNewPanel(); return; }
        /* 名字那栏按回车等于点「加进去」，填表时少挪一次鼠标 */
        if (ev.key === "Enter" && ev.target === el.newName) {
          ev.preventDefault();
          submitNewCard();
        }
      });
    }
    if (el.backupOut) el.backupOut.addEventListener("click", backupOut);
    if (el.backupIn) el.backupIn.addEventListener("click", backupIn);
    if (el.delOk) el.delOk.addEventListener("click", confirmDelete);
    if (el.delCancel) el.delCancel.addEventListener("click", closeModal);
    if (el.delX) el.delX.addEventListener("click", closeModal);
    if (el.delModal) {
      el.delModal.addEventListener("click", function (ev) {
        if (ev.target === el.delModal) closeModal();
      });
    }
    if (el.nameOk) el.nameOk.addEventListener("click", confirmName);
    if (el.nameCancel) el.nameCancel.addEventListener("click", closeNameModal);
    if (el.nameX) el.nameX.addEventListener("click", closeNameModal);
    if (el.nameModal) {
      el.nameModal.addEventListener("click", function (ev) {
        if (ev.target === el.nameModal) closeNameModal();
      });
    }
    if (el.nameInput) {
      el.nameInput.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") { ev.preventDefault(); confirmName(); }
      });
    }

    /* Esc 逐层退：先关弹窗，再关新建面板。新建面板不是模态的，
       但它在最上层，键盘用户的直觉是先撤掉眼前这一层 */
    /* 详情面板的三个出口：右上 X、底部关闭、复制（复制完不关，方便核对） */
    if (el.detailX) el.detailX.addEventListener("click", closeDetail);
    if (el.detailClose) el.detailClose.addEventListener("click", closeDetail);
    if (el.detailCopy) el.detailCopy.addEventListener("click", copyDetail);

    /* Esc 逐层退：先关弹窗，再关新建面板，最后关详情。新建面板不是模态的，
       但它在最上层，键盘用户的直觉是先撤掉眼前这一层 */
    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (el.delModal && !el.delModal.classList.contains("is-hidden")) {
        closeModal();
        return;
      }
      if (el.nameModal && !el.nameModal.classList.contains("is-hidden")) {
        closeNameModal();
        return;
      }
      if (el.newPanel && !el.newPanel.classList.contains("is-hidden")) {
        closeNewPanel();
        return;
      }
      if (el.detail && !el.detail.classList.contains("is-hidden")) closeDetail();
    });

    Promise.all([loadCards(), loadGroups()]).then(function (res) {
      state.cards = res[0] || [];
      state.groups = res[1] || [];
      state.ready = true;
      render();
      if (!storeAvailable()) {
        setStatus(T("pgNoStorage", "这个浏览器不给存东西（隐身模式？），这次加的内容关掉就没了。"), true);
        return;
      }
      /* 申请持久化存储：授予之后磁盘紧张时浏览器不会自动清掉这个源的数据。
         没授也不算失败 —— 导出备份那条路照旧管用，只是提醒一句。 */
      if (typeof M8Backup !== "undefined" && M8Backup.requestPersist) {
        M8Backup.requestPersist().then(function (r) {
          if (r && r.granted === false) {
            setStatus(T("pgNoPersist", "浏览器没给持久化权限：磁盘紧张时这里的数据可能被清掉，记得偶尔导出备份。"), true);
          }
        });
      }
    });
  }

  return {
    init: init,
    /* 纯函数，测试直接用 */
    groupOf: groupOf,
    countIn: countIn,
    filterCards: filterCards,
    matchQuery: matchQuery,
    searchCards: searchCards,
    groupNameOf: groupNameOf,
    uniqueName: uniqueName,
    readImage: readImage,
    FILTER_ALL: FILTER_ALL,
    FILTER_NONE: FILTER_NONE,
  };
})();
