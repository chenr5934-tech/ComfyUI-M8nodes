/* ============================================================================
 * M8web · OC 工坊
 *
 * 每个原创角色一条：左边例图、右边特征词，存在本机 IndexedDB 里，下次打开还在。
 *
 * 用 IndexedDB 而不是 localStorage：例图是一张张 dataURL，localStorage 那 5MB
 * 存两三个就满了，而且它只收字符串。
 *
 * 一个容易忽略的点：**编辑时不能整列重建**。重建会把正在输入的那个 textarea
 * 换掉，光标一丢、字就断了。所以增删才 render()，改动只更新那条的脏标记。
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

const M8OC = (() => {
  "use strict";

  /* 数据存在服务器文件里：<ComfyUI>/models/M8data/webapp/oc.json。
     以前用 IndexedDB，但那个挂在「源」上 —— CUI 一关源就没了，
     换台机器也看不见。原因详见 app.js 里 M8Api 那段。 */
  const KIND = "oc";
  /* 例图最长边压到这个尺寸：原图动辄几 MB，存几十个就把配额吃光了 */
  const MAX_SIDE = 1024;

  /* 一页 12 张：4 列 × 3 行。列数交给 CSS，张数只认这个常量。 */
  const PAGE_SIZE = 12;

  const state = {
    query: "",
    list: [],     // [{ id, name, prompt, image, at, updatedAt }]
    dirty: {},    // id -> true，只活在内存里，不写库
    ready: false,
    /* 0 起的页码。检索词一变就回第一页 —— 否则会停在一个空页上 */
    page: 0,
  };

  let el = {};
  /* 点了「删掉」之后等着确认的那条。确认框只是一种拦截，
     真正落库还是走 removeOne()。 */
  let pendingDelete = -1;

  /* ------------------------------------------------------------ 存储 */

  function storeAvailable() {
    return typeof M8Api !== "undefined" && !!M8Api;
  }

  function loadAll() {
    if (!storeAvailable()) return Promise.resolve([]);
    return M8Api.list(KIND);
  }

  function saveRec(rec) {
    if (!storeAvailable()) return Promise.resolve(null);
    return M8Api.put(KIND, rec).then(function (id) {
      return id === undefined ? null : id;
    }).catch(function () { return null; });
  }

  function dropRec(id) {
    if (!storeAvailable()) return Promise.resolve(false);
    return M8Api.del(KIND, id).catch(function () { return false; });
  }

  /* ------------------------------------------------------------ 小工具 */

  function setStatus(text, warn) {
    if (!el.status) return;
    el.status.textContent = text || "";
    el.status.classList.toggle("warn", !!warn);
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;";
    });
  }

  function find(id) {
    for (let i = 0; i < state.list.length; i++) {
      if (state.list[i].id === id) return state.list[i];
    }
    return null;
  }

  /* 例图压一下再存。超大图直接塞进 IndexedDB 会把配额吃光，
     而且展示用的缩略图本来也不需要原尺寸。 */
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

  /* 复制到剪贴板。优先用 clipboard API；http 下它不是安全上下文、或者老浏览器里
     根本没有，就退回到临时 textarea + execCommand。 */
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
      } catch (e) {
        reject(e);
      }
    });
  }

  /* ------------------------------------------------------------ 渲染 */

  // 一个词能不能在这个 OC 上找到：名字 + 特征词正文，两处合一。
  // 多个词之间是 AND，空串放行 —— 理由同提示词工坊。
  function matchQuery(rec, query) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = [rec.name, rec.prompt]
      .map(function (v) { return String(v || "").toLowerCase(); })
      .join("\n");
    return words.every(function (w) { return hay.indexOf(w) !== -1; });
  }

  function visibleList(list, query) {
    return list.filter(function (rec) { return matchQuery(rec, query); });
  }

  function render() {
    if (!el.list) return;
    el.list.innerHTML = "";
    /* 检索原先只写 state.query、没进渲染；分页要作用在可见集上，这里一并接上 */
    const list = visibleList(state.list, state.query);
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    /* 删条或换检索词之后总数会变少，页码可能越界 —— 切之前先夹回来 */
    if (state.page > pages - 1) state.page = pages - 1;
    if (state.page < 0) state.page = 0;
    const start = state.page * PAGE_SIZE;
    const slice = list.slice(start, start + PAGE_SIZE);

    const frag = document.createDocumentFragment();
    /* 序号传全局位次，不传页内序号 —— alt 里那句「OC n」才不会每页都从 1 重来 */
    slice.forEach(function (rec, i) { frag.appendChild(buildRow(rec, start + i)); });
    el.list.appendChild(frag);

    if (el.empty) el.empty.classList.toggle("is-hidden", list.length > 0);
    if (el.count) {
      el.count.textContent = list.length
        ? T("ocCount", "{n} 个 OC", { n: list.length, plural: list.length === 1 ? "" : "s" })
        : T("ocEmptyTitle", "还没有 OC");
    }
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
      bar.className = "oc-pager";

      const prev = document.createElement("button");
      prev.type = "button";
      prev.className = "ghost-btn";
      prev.dataset.page = "prev";
      prev.textContent = T("pagerPrev", "上一页");
      prev.disabled = state.page <= 0;

      const mid = document.createElement("span");
      mid.className = "oc-pager-label";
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
    /* 越界的部分由 render 夹 */
    render();
    if (el.list && el.list.scrollIntoView) {
      el.list.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }

  function buildRow(rec, index) {
    const row = document.createElement("div");
    row.className = "oc-row" + (state.dirty[rec.id] ? " dirty" : "");
    row.dataset.id = String(rec.id);

    /* --- 左：例图 --- */
    const photo = document.createElement("div");
    photo.className = "oc-photo";
    photo.title = T("ocPhotoPickTip", "点一下传例图");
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
      im.alt = T("ocPhotoAlt", "{name} 的例图", { name: rec.name || "OC " + (index + 1) });
      photo.appendChild(im);
      const tools = document.createElement("div");
      tools.className = "oc-photo-tools";
      const swap = document.createElement("button");
      swap.type = "button";
      swap.textContent = T("changeImage", "换一张图");
      swap.addEventListener("click", function (ev) {
        ev.stopPropagation();
        input.click();
      });
      const wipe = document.createElement("button");
      wipe.type = "button";
      wipe.textContent = T("ocPhotoRemove", "去掉");
      wipe.addEventListener("click", function (ev) {
        ev.stopPropagation();
        rec.image = "";
        markDirty(rec.id, true);
        saveOne(rec.id);
      });
      tools.appendChild(swap);
      tools.appendChild(wipe);
      photo.appendChild(tools);
    } else {
      const hint = document.createElement("div");
      hint.className = "oc-photo-hint";
      hint.innerHTML = '<span class="plus">＋</span><span>'
        + T("ocPhotoHint", "传一张例图") + "</span>";
      photo.appendChild(hint);
    }
    photo.addEventListener("click", function () { input.click(); });
    row.appendChild(photo);

    /* --- 右：名字 + 特征词 --- */
    const body = document.createElement("div");
    body.className = "oc-body";

    const name = document.createElement("input");
    name.className = "oc-name";
    name.type = "text";
    name.value = rec.name || "";
    name.placeholder = T("ocNamePlaceholder", "给这个 OC 起个名字");
    name.addEventListener("input", function () { touch(rec.id, { name: name.value }); });
    body.appendChild(name);

    const prompt = document.createElement("textarea");
    prompt.className = "oc-prompt";
    prompt.value = rec.prompt || "";
    prompt.placeholder = T("ocPromptPlaceholder", "把特征词写在这里：发色、瞳色、服装、体态、画风……");
    prompt.spellcheck = false;
    prompt.addEventListener("input", function () { touch(rec.id, { prompt: prompt.value }); });
    body.appendChild(prompt);

    const tools = document.createElement("div");
    tools.className = "oc-tools";

    /* 看详情：只读摊开的一屏。按钮放在复制旁边，「先看清楚」再复制是实际顺序 */
    const more = document.createElement("button");
    more.type = "button";
    more.textContent = T("detailOpen", "详情");
    more.addEventListener("click", function () { openDetail(rec.id); });

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "primary";
    copy.textContent = T("ocCopy", "复制特征词");
    copy.addEventListener("click", function () { copyOne(rec.id); });

    const save = document.createElement("button");
    save.type = "button";
    save.textContent = T("ocSave", "保存");
    save.addEventListener("click", function () { saveOne(rec.id); });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "danger";
    del.textContent = T("ocDelete", "删掉");
    /* 不直接删：先弹确认。一条里可能写着几十个字的特征词和一张例图，
       误点一下就没了。 */
    del.addEventListener("click", function () { askDelete(rec.id); });

    const st = document.createElement("span");
    st.className = "oc-state";
    st.textContent = state.dirty[rec.id] ? T("ocUnsaved", "有改动没保存") : T("ocSaved", "已保存");

    more.dataset.act = "detail";
    tools.appendChild(more);
    tools.appendChild(copy);
    tools.appendChild(save);
    tools.appendChild(del);
    tools.appendChild(st);
    body.appendChild(tools);
    row.appendChild(body);

    return row;
  }

  /* 只更新那一条的脏标记，不重建整列 ——
     重建会把正在输入的 textarea 换掉，光标一丢字就断了 */
  function markDirty(id, on) {
    state.dirty[id] = !!on;
    if (!el.list) return;
    const row = el.list.querySelector ? el.list.querySelector('[data-id="' + id + '"]') : null;
    if (!row) return;
    row.classList.toggle("dirty", !!on);
    const st = row.querySelector ? row.querySelector(".oc-state") : null;
    if (st) st.textContent = on ? T("ocUnsaved", "有改动没保存") : T("ocSaved", "已保存");
  }

  /* ------------------------------------------------------------ 操作 */

  function touch(id, patch) {
    const rec = find(id);
    if (!rec) return;
    Object.keys(patch).forEach(function (k) { rec[k] = patch[k]; });
    markDirty(id, true);
  }

  function saveOne(id) {
    const rec = find(id);
    if (!rec) return Promise.resolve(false);
    rec.updatedAt = Date.now();
    return saveRec(rec).then(function () {
      markDirty(id, false);
      setStatus(T("ocSaveDone", "存好了。"));
      return true;
    });
  }

  /* ------------------------------------------------------------ 看详情 */

  /* 只读摊开：把整段特征词和整张图放出来，不改任何东西。
     跟新建面板一样是非模态 —— 无遮罩、不锁滚动、点外面不关，Esc 才关。 */
  function fmtTime(ts) {
    if (!ts) return "—";
    try {
      return new Date(ts).toLocaleString();
    } catch (e) {
      return "—";
    }
  }

  function openDetail(id) {
    const rec = find(id);
    if (!rec || !el.detail) return;
    state.detailId = id;
    if (el.detailName) el.detailName.textContent = rec.name || T("detailUntitled", "（还没起名字）");
    if (el.detailPrompt) el.detailPrompt.textContent = rec.prompt || T("detailEmpty", "还没写内容");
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
    if (!id || !el.list || !el.list.querySelector) return;
    const row = el.list.querySelector('[data-id="' + id + '"]');
    const btn = row && row.querySelector ? row.querySelector('[data-act="detail"]') : null;
    if (btn) btn.focus();
  }

  function copyDetail() {
    const rec = find(state.detailId);
    if (rec) copyOne(rec.id);
  }

  function copyOne(id) {
    const rec = find(id);
    if (!rec) return;
    const text = rec.prompt || "";
    if (!text) {
      setStatus(T("ocCopyEmpty", "这条还没写特征词。"), true);
      return;
    }
    copyText(text).then(function () {
      setStatus(T("ocCopyDone", "特征词复制好了，直接粘去用。"));
    }).catch(function () {
      setStatus(T("ocCopyFailed", "复制没成功，手动选一下文本吧。"), true);
    });
  }

  function setPhoto(id, file) {
    const rec = find(id);
    if (!rec) return;
    setStatus(T("ocReading", "正在读图…"));
    readImage(file).then(function (dataUrl) {
      if (!dataUrl) {
        setStatus(T("ocImageUnreadable", "这张图读不出来。"), true);
        return;
      }
      rec.image = dataUrl;
      /* 图直接落盘：它不像文字那样能随手重打，丢了就没了 */
      rec.updatedAt = Date.now();
      return saveRec(rec).then(function () {
        markDirty(id, false);
        refreshRowMedia(id);
        setStatus(T("ocPhotoDone", "例图换好了。"));
      });
    });
  }

  /* 换图只动这一条的图片区，不重建整列（免得把隔壁正在输入的内容打断） */
  function refreshRowMedia(id) {
    const rec = find(id);
    if (!rec || !el.list || !el.list.querySelector) return;
    const row = el.list.querySelector('[data-id="' + id + '"]');
    if (!row) return;
    const photo = row.querySelector(".oc-photo");
    if (!photo) return;
    const input = photo.querySelector('input[type="file"]');
    photo.innerHTML = "";
    if (input) photo.appendChild(input);
    const im = document.createElement("img");
    im.src = rec.image;
    im.alt = T("ocPhotoAlt", "{name} 的例图", { name: rec.name || "OC" });
    photo.appendChild(im);
    const tools = document.createElement("div");
    tools.className = "oc-photo-tools";
    const swap = document.createElement("button");
    swap.type = "button";
    swap.textContent = T("changeImage", "换一张图");
    swap.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (input) input.click();
    });
    const wipe = document.createElement("button");
    wipe.type = "button";
    wipe.textContent = T("ocPhotoRemove", "去掉");
    wipe.addEventListener("click", function (ev) {
      ev.stopPropagation();
      rec.image = "";
      saveRec(rec).then(function () { render(); });
    });
    tools.appendChild(swap);
    tools.appendChild(wipe);
    photo.appendChild(tools);
  }

  /* 新建面板里那只还没落库的例图，存成 dataURL —— 和 rec.image 同一个形状，
     保存时原样塞进记录里就行，不另造第二套存储。 */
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
    setStatus(T("ocReading", "正在读图…"));
    readImage(file).then(function (dataUrl) {
      if (!dataUrl) {
        setStatus("");
        showPhotoError(T("ocImageUnreadable", "这张图读不出来。"));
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

  /* 落库 + 追加到末尾。add() 和「新建面板」都走这里，省得两条路各写一遍。
     存不进去时记录仍然进内存列表（脚本化造数据靠这条路），但会打上
     stored=false（非枚举，不会跟着写进库）—— 调用方据此说清楚「关掉就没了」，
     不假装存上了。 */
  function createOC(name, prompt, image) {
    const rec = {
      name: name,
      prompt: prompt,
      image: image || "",
      at: Date.now(),
      updatedAt: Date.now(),
    };
    return saveRec(rec).then(function (id) {
      const stored = id !== null && id !== undefined;
      rec.id = stored
        ? id
        : (state.list.length ? Math.max.apply(null, state.list.map(function (r) { return r.id; })) + 1 : 1);
      /* 不可枚举：JSON 序列化会跳过它，不会污染 oc.json 里的记录 */
      Object.defineProperty(rec, "stored", { value: stored, writable: true, configurable: true });
      state.list.push(rec);
      return rec;
    });
  }

  /* 程序化新增一条空记录：老入口，脚本化造数据和回归测试都靠它 */
  function add() {
    return createOC("", "", "").then(function (rec) {
      render();
      if (rec && rec.stored === false) {
        setStatus(T("ocNoStore", "这个浏览器不给存东西，这次加的内容关掉页面就没了。"), true);
        return rec;
      }
      setStatus(T("ocAdded", "加了一条，左边传例图、右边写特征词。"));
      return rec;
    });
  }

  /* 新建不再当场插一条空记录：先填名字与例图，确认后才落库，
     位置就是自然顺序的最后一格。 */
  function openNewOC() {
    if (!el.newPanel) return;
    if (el.newName) el.newName.value = "";
    if (el.newPrompt) el.newPrompt.value = "";
    clearDraftPhoto();
    el.newPanel.classList.remove("is-hidden");
    if (el.newName && el.newName.focus) el.newName.focus();
  }

  /* Esc / 放弃修改 / 保存之后都走这里。面板里填的东西一律不落库，
     焦点交回「新建」按钮 —— 不然焦点留在已隐藏的面板里，键盘用户下一步没处落。 */
  function closeNewOCPanel() {
    if (!el.newPanel) return;
    el.newPanel.classList.add("is-hidden");
    clearDraftPhoto();
    if (el.addBtn && el.addBtn.focus) el.addBtn.focus();
  }

  function submitNewOC() {
    const name = el.newName ? String(el.newName.value).trim() : "";
    if (!name) {
      setStatus(T("ocNeedName", "先给它起个名字。"), true);
      if (el.newName && el.newName.focus) el.newName.focus();
      return;
    }
    const prompt = el.newPrompt ? String(el.newPrompt.value).trim() : "";
    createOC(name, prompt, draftImage).then(function (rec) {
      /* 跳到最后一页，不然「加进去了」在眼皮底下看不见 */
      const list = visibleList(state.list, state.query);
      state.page = Math.max(0, Math.ceil(list.length / PAGE_SIZE) - 1);
      render();
      closeNewOCPanel();
      if (!rec || rec.stored === false) {
        setStatus(T("newNoStorage", "没存上：这个浏览器不给存东西，这条关掉页面就没了"), true);
        return;
      }
      setStatus(T("ocAddedOne", "加进去了：{name}", { name: name }));
      if (el.list && el.list.scrollIntoView) {
        el.list.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }

  /* ------------------------------------------------------------ 删除确认 */

  function askDelete(id) {
    const rec = find(id);
    if (!rec) return;
    pendingDelete = id;
    if (el.delText) {
      /* 名字是用户自己输入的，拼进 HTML 前先转义 —— 不然名字里带个尖括号
         就能把这段结构撕坏。 */
      const who = rec.name ? rec.name : T("ocUnnamed", "这一条");
      el.delText.innerHTML =
        T("ocDelAsk", '要删掉 <b class="who">「{who}」</b> 吗？', { who: esc(who) }) +
        '<span class="sub">' +
        T("ocDelSub", "删了找不回来。例图和特征词都会一起没掉。") +
        "</span>";
    }
    if (el.delModal) el.delModal.classList.remove("is-hidden");
    document.body.classList.add("modal-open");
    /* 焦点默认落在「取消」上：这个框弹出来是因为手滑，默认该是「算了」 */
    if (el.delCancel && el.delCancel.focus) el.delCancel.focus();
  }

  function closeDelete() {
    pendingDelete = -1;
    if (el.delModal) el.delModal.classList.add("is-hidden");
    document.body.classList.remove("modal-open");
  }

  function confirmDelete() {
    const id = pendingDelete;
    closeDelete();
    if (id >= 0) removeOne(id);
  }

  function removeOne(id) {
    const rec = find(id);
    if (!rec) return;
    state.list = state.list.filter(function (r) { return r.id !== id; });
    delete state.dirty[id];
    dropRec(id).then(function () { render(); });
    setStatus(T("delDone", "删掉了。"));
  }

  /* ------------------------------------------------------------ 备份 */

  /* 数据存在浏览器的 IndexedDB 里，而它挂在「源」（scheme + host + port）上。
     更新插件不影响它，但换成 localhost 打开、清浏览器数据、换台机器，就都看不见了。
     导出是唯一能兜住这些的办法。 */

  function backupOut() {
    if (!state.list.length) {
      setStatus(T("backupNothingHere", "这里还没有东西可以导出。"), true);
      return;
    }
    const text = M8Backup.envelope("oc", state.list);
    M8Backup.download(M8Backup.fileNameFor("oc"), text);
    setStatus(T("ocExportDone", "导出好了：{n} 个 OC，{size}。存到一个安全的地方去。", {
      n: state.list.length,
      plural: state.list.length === 1 ? "" : "s",
      size: M8Backup.fmtSize(text.length),
    }));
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
        if (obj.kind !== "oc") {
          const other = M8Backup.KINDS[obj.kind];
          throw new Error(T("ocBackupKind", "这份备份是「{kind}」的，不是 OC 工坊的。",
            { kind: other ? other.title : obj.kind }));
        }
        return M8Backup.confirmImport(M8Backup.KINDS.oc.title, obj.data.length, state.list.length)
          .then(function (mode) {
            if (!mode) return null;
            return applyImport(obj.data, mode);
          });
      });
    }).catch(function (e) {
      setStatus(e && e.message ? e.message : T("importFailed", "导入失败。"), true);
    });
  }

  function applyImport(rows, mode) {
    if (mode === "replace") {
      const old = state.list.slice();
      return Promise.all(old.map(function (r) { return dropRec(r.id); }))
        .then(function () {
          return Promise.all(rows.map(function (r) {
            const c = Object.assign({}, r);
            delete c.id;
            return saveRec(c).then(function (key) { c.id = key; return c; });
          }));
        })
        .then(function (list) {
          state.list = list;
          state.dirty = {};
          render();
          setStatus(T("ocImportReplaced", "替换完成：现在有 {n} 个 OC。", {
            n: list.length,
            plural: list.length === 1 ? "" : "s",
          }));
        });
    }
    const plan = M8Backup.mergeRows(state.list, rows, function (x) { return x.name; });
    return Promise.all(plan.fresh.map(function (c) {
      return saveRec(c).then(function (key) {
        c.id = key;
        state.list.push(c);
      });
    })).then(function () {
      render();
      setStatus(T("ocImportMerged", "导入完成：新增 {added} 个，跳过同名的 {skipped} 个。", {
        added: plan.fresh.length,
        skipped: plan.skipped.length,
      }));
    });
  }

  /* ------------------------------------------------------------ 入口 */

  function byId(id) { return document.getElementById(id); }

  function init() {
    el = {
      list: byId("ocList"),
    search: byId("ocSearch"),
    searchClear: byId("ocSearchClear"),
      empty: byId("ocEmpty"),
      count: byId("ocCount"),
      addBtn: byId("ocAdd"),
      status: byId("ocStatus"),
      backupOut: byId("ocBackupOut"),
      backupIn: byId("ocBackupIn"),
      pagerTop: byId("ocPagerTop"),
      pagerBottom: byId("ocPagerBottom"),
      newPanel: byId("ocNewPanel"),
      newName: byId("ocNewName"),
      newPrompt: byId("ocNewPrompt"),
      newOk: byId("ocNewOk"),
      newCancel: byId("ocNewCancel"),
      newX: byId("ocNewX"),
      newDrop: byId("ocNewDrop"),
      newDropEmpty: byId("ocNewDropEmpty"),
      newPhoto: byId("ocNewPhoto"),
      newPreview: byId("ocNewPreview"),
      newTools: byId("ocNewTools"),
      newSwap: byId("ocNewSwap"),
      newClear: byId("ocNewClear"),
      newErr: byId("ocNewErr"),
      delModal: byId("ocDelModal"),
      delText: byId("ocDelText"),
      delX: byId("ocDelX"),
      delCancel: byId("ocDelCancel"),
      delOk: byId("ocDelOk"),
      detail: byId("ocDetail"),
      detailName: byId("ocDetailName"),
      detailPrompt: byId("ocDetailPrompt"),
      detailTime: byId("ocDetailTime"),
      detailMedia: byId("ocDetailMedia"),
      detailImg: byId("ocDetailImg"),
      detailCopy: byId("ocDetailCopy"),
      detailClose: byId("ocDetailClose"),
      detailX: byId("ocDetailX"),
    };
    if (!el.list) return;
    /* 检索：input 即时过滤，Esc 或点 × 清空。不做防抖 ——
       本地数组过滤，几百条也是毫秒级，加延时反而让人觉得打字没反应 */
    function clearQuery() {
      if (el.search) el.search.value = "";
      state.query = "";
      /* 换检索词就回第一页：否则搜完可能停在一个空页上 */
      state.page = 0;
      render();
      if (el.searchClear) el.searchClear.classList.add("is-hidden");
      if (el.search) el.search.focus();
    }
    if (el.search) {
      el.search.addEventListener("input", function () {
        state.query = String(el.search.value || "");
        state.page = 0;
        render();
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


    if (el.addBtn) el.addBtn.addEventListener("click", openNewOC);

    /* 两组分页条共用一份委派：按钮上放 data-page，不复制两套 id 和事件 ——
       复制两份 HTML 各绑一次，迟早会漏掉一处 */
    [el.pagerTop, el.pagerBottom].forEach(function (host) {
      if (!host) return;
      host.addEventListener("click", function (ev) {
        const btn = ev.target && ev.target.closest ? ev.target.closest("[data-page]") : null;
        if (!btn || btn.disabled) return;
        goPage(btn.dataset.page === "prev" ? -1 : 1);
      });
    });

    if (el.newOk) el.newOk.addEventListener("click", submitNewOC);
    if (el.newCancel) el.newCancel.addEventListener("click", closeNewOCPanel);
    if (el.newX) el.newX.addEventListener("click", closeNewOCPanel);

    /* 例图：点投放区、按回车/空格、点「换一张」都走同一个 file input；
       拖进来的图也走 pickDraftPhoto —— 两条路只有一份类型检查 */
    if (el.newPhoto) {
      el.newPhoto.addEventListener("change", function () {
        const f = el.newPhoto.files && el.newPhoto.files[0];
        el.newPhoto.value = "";
        if (f) pickDraftPhoto(f);
      });
    }
    if (el.newDrop) {
      el.newDrop.addEventListener("click", function (ev) {
        if (ev.target === el.newPhoto) return;
        if (el.newPhoto) el.newPhoto.click();
      });
      el.newDrop.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          if (el.newPhoto) el.newPhoto.click();
        }
      });
      /* dragover 不挡默认行为的话，浏览器会直接把图打开在新标签页 */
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
        pickDraftPhoto(dt && dt.files && dt.files[0]);
      });
    }
    if (el.newSwap) {
      el.newSwap.addEventListener("click", function () {
        if (el.newPhoto) el.newPhoto.click();
      });
    }
    if (el.newClear) el.newClear.addEventListener("click", clearDraftPhoto);

    /* 详情面板的三个出口：右上 X、底部关闭、复制特征词（复制完不关，方便核对） */
    if (el.detailX) el.detailX.addEventListener("click", closeDetail);
    if (el.detailClose) el.detailClose.addEventListener("click", closeDetail);
    if (el.detailCopy) el.detailCopy.addEventListener("click", copyDetail);

    if (el.newPanel) {
      el.newPanel.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") { closeNewOCPanel(); return; }
        /* 单行输入里按回车等于点「保存」，填表时少挪一次鼠标 */
        if (ev.key === "Enter" && ev.target === el.newName) {
          ev.preventDefault();
          submitNewOC();
        }
      });
    }
    if (el.backupOut) el.backupOut.addEventListener("click", backupOut);
    if (el.backupIn) el.backupIn.addEventListener("click", backupIn);

    /* 确认框的几条退出路径：X、取消、点遮罩、Esc */
    if (el.delX) el.delX.addEventListener("click", closeDelete);
    if (el.delCancel) el.delCancel.addEventListener("click", closeDelete);
    if (el.delOk) el.delOk.addEventListener("click", confirmDelete);
    if (el.delModal) {
      el.delModal.addEventListener("click", function (ev) {
        if (ev.target === el.delModal) closeDelete();
      });
    }
    /* Esc 是面板唯一的退出捷径：点在面板外不关（非模态误关代价太大），
       但焦点跑到页面上别处之后 Esc 也得管用，所以挂在 document 上 */
    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (el.delModal && !el.delModal.classList.contains("is-hidden")) {
        closeDelete();
        return;
      }
      if (el.newPanel && !el.newPanel.classList.contains("is-hidden")) {
        closeNewOCPanel();
        return;
      }
      /* 新建面板的 z 更高，先关它；详情单独一层，两者都开时按层级从外往里关 */
      if (el.detail && !el.detail.classList.contains("is-hidden")) closeDetail();
    });

    /* 先渲染一次。IndexedDB 是异步的 —— 等它回来才第一次 render 的话，
       页面会先空白一会儿；它要是慢或者卡住，就一直空白着，
       用户会以为这个功能坏了。空状态本来也该在没数据时立刻显示出来。 */
    render();

    if (!storeAvailable()) {
      setStatus(T("ocNoStore", "这个浏览器不给存东西，这次加的内容关掉页面就没了。"), true);
      return;
    }

    loadAll().then(function (rows) {
      state.list = (rows || []).filter(Boolean).sort(function (a, b) {
        return (b.at || 0) - (a.at || 0);
      });
      state.ready = true;
      render();
      /* 申请持久化存储：授予之后磁盘紧张时浏览器不会自动清掉这个源的数据。
         没授也不算失败 —— 导出备份那条路照旧管用，只是提醒一句。 */
      if (typeof M8Backup !== "undefined" && M8Backup.requestPersist) {
        M8Backup.requestPersist().then(function (r) {
          if (r && r.granted === false) {
            setStatus(T("ocNoPersist", "浏览器没给持久化权限：磁盘紧张时这里的数据可能被清掉，记得偶尔导出备份。"), true);
          }
        });
      }
    });
  }

  return {
    init: init,
    state: state,
    add: add,
    askDelete: askDelete,
    closeDelete: closeDelete,
    confirmDelete: confirmDelete,
    pendingDelete: function () { return pendingDelete; },
    removeOne: removeOne,
    touch: touch,
    saveOne: saveOne,
    copyOne: copyOne,
    setPhoto: setPhoto,
    copyText: copyText,
    readImage: readImage,
    _render: render,
    _el: function () { return el; },
  };
})();
