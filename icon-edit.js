/* Edit mode for /start-edit and /start2-edit.
   Drag to reposition. Hover an icon for the menu. edits complete writes start.html or start2. */
(function () {
  var s = document.currentScript;
  var FILE = s.getAttribute("data-file");
  var HOME = s.getAttribute("data-home") || "/start";
  var REPO = "https://api.github.com/repos/SF2021-dev/spades/contents/";
  var dragging = null, clone = null, ox = 0, oy = 0, startX = 0, startY = 0, moved = false;
  var THRESH = 6;
  var menu, modal, fileInput, pasteOn = null;

  function css() {
    var tag = document.createElement("style");
    tag.textContent = [
      "body.icon-edit .search, body.icon-edit .hint { z-index: 50; }",
      "body.icon-edit .icons-area { top: 128px; bottom: 48px; overflow: hidden; }",
      ".edit-bar { position:absolute; top:78px; left:20px; right:290px; display:flex; justify-content:flex-start; align-items:center; gap:10px; z-index:40; pointer-events:none; }",
      ".edit-bar > * { pointer-events:auto; }",
      ".edits-complete {",
      "  background:#fbe646; color:#1a1200; border:0; border-radius:8px; font-weight:800; font-size:15px; padding:7px 14px; cursor:pointer; }",
      ".edits-complete:disabled { opacity:0.6; cursor:wait; }",
      ".icon-sq { position:relative; }",
      ".icon-dots { display:none; position:absolute; top:2px; right:2px; width:18px; height:22px; padding:0; border:0; border-radius:4px;",
      "  background:rgba(0,0,0,0.78); color:#fff; font-size:16px; line-height:22px; text-align:center; cursor:pointer; z-index:5; }",
      ".icon-sq:hover .icon-dots, .icon-sq.menu-open .icon-dots { display:block; }",
      ".icon-menu { position:fixed; z-index:80; display:none; flex-direction:column; min-width:110px; background:#1a1200; border:1px solid #fbe646; border-radius:8px; overflow:hidden; }",
      ".icon-menu button { background:transparent; color:#fbe646; border:0; text-align:left; padding:8px 12px; cursor:pointer; font:600 15px Inter,sans-serif; }",
      ".icon-menu button:hover { background:rgba(251,230,70,0.16); }",
      ".icon-pick { position:fixed; inset:0; z-index:90; background:rgba(0,0,0,0.55); display:flex; align-items:center; justify-content:center; }",
      ".icon-pick .box { background:#1a1200; border:1px solid #fbe646; border-radius:12px; padding:18px 18px 14px; width:280px; color:#fbe646; font:600 15px Inter,sans-serif; }",
      ".icon-pick p { margin:0 0 12px; }",
      ".icon-pick button { display:block; width:100%; margin:8px 0 0; background:#fbe646; color:#1a1200; border:0; border-radius:8px; font-weight:800; font-size:15px; padding:8px 10px; cursor:pointer; }",
      ".icon-pick .cancel { background:transparent; color:#fbe646; border:1px solid #fbe646; }",
      ".new-icon { background:transparent; color:#fbe646; border:1px solid #fbe646; border-radius:8px; font-weight:800; font-size:15px; padding:7px 14px; cursor:pointer; }"
    ].join("\n");
    document.head.appendChild(tag);
  }

  function sortShortRows() {
    if (window.balanceStartIconRows) window.balanceStartIconRows();
  }

  function placeNew(url, dataUrl, title) {
    var area = document.querySelector(".icons-area");
    var rows = Array.prototype.slice.call(area.querySelectorAll(".icon-row"));
    var row = rows.length ? rows[rows.length - 1] : null;
    if (!row) {
      row = document.createElement("div");
      row.className = "icon-row";
      var anchor = area.querySelector(":scope > .new-icon");
      if (anchor) area.insertBefore(row, anchor);
      else area.appendChild(row);
    }
    var a = document.createElement("a");
    a.className = "icon-sq";
    a.href = url;
    a.title = title || "";
    var img = document.createElement("img");
    img.src = dataUrl;
    img.alt = title || "";
    a.appendChild(img);
    row.appendChild(a);
    arm(a);
    sortShortRows();
  }

  function closeMenu() {
    if (menu) menu.style.display = "none";
    Array.prototype.forEach.call(document.querySelectorAll(".icon-sq.menu-open"), function (n) { n.classList.remove("menu-open"); });
  }

  function arm(icon) {
    if (icon.querySelector(".icon-dots")) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "icon-dots";
    b.setAttribute("aria-label", "Menu");
    b.textContent = "\u22EE";
    b.addEventListener("mousedown", function (e) { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var open = menu.style.display === "flex" && menu._icon === icon;
      closeMenu();
      if (open) return;
      var r = b.getBoundingClientRect();
      menu.style.display = "flex";
      menu.style.left = Math.max(8, r.right - 110) + "px";
      menu.style.top = (r.bottom + 4) + "px";
      menu._icon = icon;
      icon.classList.add("menu-open");
    });
    icon.appendChild(b);
  }

  function cleanup() {
    if (dragging) dragging.style.opacity = "";
    if (clone) { clone.remove(); clone = null; }
    dragging = null;
    moved = false;
  }

  function onMove(e) {
    if (!dragging) return;
    var dx = e.clientX - startX, dy = e.clientY - startY;
    if (!moved && (dx * dx + dy * dy) < THRESH * THRESH) return;
    if (!moved) {
      moved = true;
      closeMenu();
      var r = dragging.getBoundingClientRect();
      ox = startX - r.left;
      oy = startY - r.top;
      clone = dragging.cloneNode(true);
      clone.style.cssText = "position:fixed;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px;z-index:9999;pointer-events:none;opacity:0.9;margin:0;";
      document.body.appendChild(clone);
      dragging.style.opacity = "0.3";
    }
    clone.style.left = (e.clientX - ox) + "px";
    clone.style.top = (e.clientY - oy) + "px";
  }

  function hit(x, y) {
    var list = Array.prototype.slice.call(document.querySelectorAll(".icon-sq")).filter(function (n) { return n !== dragging; });
    var i, r;
    for (i = 0; i < list.length; i++) {
      r = list[i].getBoundingClientRect();
      if (y < r.top - 12 || y > r.bottom + 12) continue;
      var mid = r.left + r.width / 2;
      if (x >= r.left + 8 && x <= r.right - 8) return { type: "swap", icon: list[i] };
      if (x >= r.left - 24 && x < mid) {
        var prev = list[i].previousElementSibling;
        if (prev && prev.classList.contains("icon-sq") && prev !== dragging) return { type: "between", left: prev, right: list[i] };
        return { type: "swap", icon: list[i] };
      }
      if (x > mid && x <= r.right + 24) {
        var next = list[i].nextElementSibling;
        if (next && next.classList.contains("icon-sq") && next !== dragging) return { type: "between", left: list[i], right: next };
        return { type: "swap", icon: list[i] };
      }
    }
    var rows = document.querySelectorAll(".icon-row");
    for (i = 0; i < rows.length; i++) {
      var kids = Array.prototype.filter.call(rows[i].children, function (k) {
        return k.classList && k.classList.contains("icon-sq") && k !== dragging;
      });
      for (var j = 0; j < kids.length - 1; j++) {
        var a = kids[j].getBoundingClientRect();
        var b = kids[j + 1].getBoundingClientRect();
        if (y < a.top - 12 || y > a.bottom + 12) continue;
        if (x > a.right - 6 && x < b.left + 6) return { type: "between", left: kids[j], right: kids[j + 1] };
      }
    }
    return null;
  }

  function insertBetween(left, right) {
    var row = right.parentNode;
    var last = row.lastElementChild;
    while (last && !last.classList.contains("icon-sq")) last = last.previousElementSibling;
    var oldParent = dragging.parentNode;
    var oldNext = dragging.nextSibling;
    if (last && last !== dragging && last !== left && last !== right) {
      dragging.remove();
      if (oldNext && oldNext.parentNode === oldParent) oldParent.insertBefore(last, oldNext);
      else oldParent.appendChild(last);
    }
    row.insertBefore(dragging, right);
  }

  function onUp(e) {
    if (!dragging) return;
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (moved) {
      var place = hit(e.clientX, e.clientY);
      if (place) {
        if (place.type === "swap") {
          var icon = dragging, other = place.icon;
          var p1 = icon.parentNode, n1 = icon.nextSibling;
          var p2 = other.parentNode, n2 = other.nextSibling;
          if (n1 === other) p1.insertBefore(other, icon);
          else if (n2 === icon) p2.insertBefore(icon, other);
          else { p1.insertBefore(other, n1); p2.insertBefore(icon, n2); }
        } else insertBetween(place.left, place.right);
        sortShortRows();
      }
    }
    cleanup();
  }

  // cover = true: fill the 128x128 square (scale up, center-crop the overflow) instead of fitting the whole image inside.
  function blobToIcon(blob, cover) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var c = document.createElement("canvas");
        c.width = 128; c.height = 128;
        var ctx = c.getContext("2d");
        var scale = cover ? Math.max(128 / img.width, 128 / img.height) : Math.min(128 / img.width, 128 / img.height);
        var w = img.width * scale, h = img.height * scale;
        ctx.clearRect(0, 0, 128, 128);
        ctx.drawImage(img, (128 - w) / 2, (128 - h) / 2, w, h);
        resolve(c.toDataURL("image/png"));
      };
      img.onerror = function () { reject(new Error("Could not read that image.")); };
      img.src = URL.createObjectURL(blob);
    });
  }

  function chooseImage(linkUrl) {
    return new Promise(function (resolve) {
      var box = document.createElement("div");
      box.className = "icon-pick";
      box.innerHTML = '<div class="box"><p>Icon image</p><button type="button" data-a="up">upload image</button><button type="button" data-a="paste">paste image</button><button type="button" data-a="url">Image URL</button><button type="button" data-a="extract">Extract from link</button><div data-urlrow style="display:none;"><input data-url type="url" placeholder="https://..." style="width:100%;box-sizing:border-box;margin-top:8px;padding:8px;border-radius:8px;border:1px solid #fbe646;background:#000;color:#fff;"><button type="button" data-a="useurl">use this image</button></div><p data-note style="font-weight:500;font-size:13px;min-height:1.2em;"></p><button type="button" class="cancel" data-a="cancel">cancel</button></div>';
      document.body.appendChild(box);
      modal = box;
      var note = box.querySelector("[data-note]");
      var urlRow = box.querySelector("[data-urlrow]");
      var urlInput = box.querySelector("[data-url]");
      function finish(url) { window.removeEventListener("paste", onPaste); box.remove(); modal = null; resolve(url || ""); }
      function useImageUrl(raw) {
        raw = String(raw || "").trim();
        if (!raw) { note.textContent = "Paste the image address."; return; }
        if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
        note.textContent = "Loading\u2026";
        fetch(raw).then(function (r) {
          if (!r.ok) throw new Error("bad");
          return r.blob();
        }).then(blobToIcon).then(finish).catch(function () {
          var probe = new Image();
          probe.onload = function () { finish(raw); };
          probe.onerror = function () { note.textContent = "Could not load that image."; };
          probe.src = raw;
        });
      }
      var extracting = false;
      function extractFromLink() {
        if (extracting) return;
        var link = validUrl(linkUrl);
        if (!link) {
          var entered = prompt("Enter the link URL first:", "https://");
          if (entered == null) return;
          link = validUrl(entered);
          if (!link) { note.textContent = "Enter the link URL first (like https://example.com)."; return; }
          linkUrl = link;
        }
        extracting = true;
        note.textContent = "Taking screenshot of " + new URL(link).hostname.replace(/^www\./, "") + "\u2026";
        var ctl = typeof AbortController === "function" ? new AbortController() : null;
        var timer = ctl ? setTimeout(function () { ctl.abort(); }, 45000) : null;
        fetch("/api/extract-icon?url=" + encodeURIComponent(link), { credentials: "same-origin", signal: ctl ? ctl.signal : undefined })
          .then(function (r) {
            if (r.status === 401 || r.status === 403 || (r.redirected && /\/register/.test(r.url))) throw new Error("login");
            if (!r.ok) throw new Error("bad");
            return r.blob();
          })
          .then(function (blob) {
            if (!/^image\//.test(blob.type || "")) throw new Error("bad");
            return blobToIcon(blob, true);
          })
          .then(function (dataUrl) { extracting = false; finish(dataUrl); })
          .catch(function (err) {
            extracting = false;
            note.textContent = (err && err.message === "login") ? "Please log in first, then try again." : "Could not take a screenshot of that link. Pick another option.";
          })
          .then(function () { if (timer) clearTimeout(timer); });
      }
      function onPaste(e) {
        var items = (e.clipboardData && e.clipboardData.items) || [];
        for (var i = 0; i < items.length; i++) {
          if (items[i].type.indexOf("image") === 0) {
            e.preventDefault();
            blobToIcon(items[i].getAsFile()).then(finish).catch(function (err) { note.textContent = err.message; });
            return;
          }
        }
        note.textContent = "Copy the picture itself, then press Ctrl+V.";
      }
      urlInput.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); useImageUrl(urlInput.value); }
      });
      window.addEventListener("paste", onPaste);
      box.addEventListener("click", function (e) {
        var act = e.target.getAttribute && e.target.getAttribute("data-a");
        if (act === "cancel" || e.target === box) finish("");
        else if (act === "up") fileInput.click();
        else if (act === "paste") { note.textContent = "Press Ctrl+V."; }
        else if (act === "url") { urlRow.style.display = "block"; urlInput.focus(); }
        else if (act === "useurl") useImageUrl(urlInput.value);
        else if (act === "extract") extractFromLink();
      });
      pasteOn = finish;
    });
  }

  function validUrl(raw) {
    var url = String(raw || "").trim();
    if (!url) return "";
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    try {
      var u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      var host = u.hostname;
      if (!host || host === "https" || host === "http") return "";
      if (host !== "localhost" && host.indexOf(".") < 0) return "";
      if (/[<>\s]/.test(u.href)) return "";
      return u.href;
    } catch (e) {
      return "";
    }
  }

  function askUrl(current) {
    var entered = prompt("URL", current || "https://");
    if (entered == null) return "";
    var good = validUrl(entered);
    if (!good) {
      alert("That is not a valid web address. Use a full address like https://example.com");
      return askUrl(entered.trim() || "https://");
    }
    return good;
  }

  function editIcon(icon) {
    var url = askUrl(icon.getAttribute("href") || "https://");
    if (!url) return;
    chooseImage(url).then(function (dataUrl) {
      if (!dataUrl) return;
      icon.setAttribute("href", url);
      var img = icon.querySelector("img");
      if (!img) {
        img = document.createElement("img");
        icon.insertBefore(img, icon.firstChild);
      }
      img.src = dataUrl;
      var name = "";
      try { name = new URL(url).hostname.replace(/^www\./, ""); } catch (e) {}
      if (name) { icon.title = name; img.alt = name; }
    });
  }

  function deleteIcon(icon) {
    var row = icon.parentNode;
    icon.remove();
    if (row && !row.querySelector(".icon-sq")) row.remove();
    sortShortRows();
  }

  function toB64(str) {
    var bytes = new TextEncoder().encode(str), bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function fromB64(b64) {
    var bin = atob(String(b64).replace(/\s/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/&/g, "\u0026amp;").replace(/"/g, "\u0026quot;").replace(/</g, "\u0026lt;");
  }

  function rowsHtml() {
    var html = "";
    Array.prototype.forEach.call(document.querySelectorAll(".icon-row"), function (row) {
      var icons = row.querySelectorAll(".icon-sq");
      if (!icons.length) return;
      html += "        <div class=\"icon-row\">\n";
      Array.prototype.forEach.call(icons, function (a) {
        var img = a.querySelector("img");
        var src = img ? (img.getAttribute("src") || "") : "";
        var title = a.getAttribute("title") || "";
        html += "            <a class=\"icon-sq\" href=\"" + esc(a.getAttribute("href") || "") + "\" title=\"" + esc(title) + "\"><img src=\"" + esc(src) + "\" alt=\"" + esc(title) + "\"></a>\n";
      });
      html += "        </div>\n";
    });
    return html;
  }

  function spliceArea(html, inner) {
    var key = '<div class="icons-area">';
    var start = html.indexOf(key);
    if (start < 0) throw new Error("Could not find the icons on the saved page.");
    var i = start + key.length, depth = 1;
    while (i < html.length && depth) {
      var open = html.indexOf("<div", i);
      var close = html.indexOf("</div>", i);
      if (close < 0) throw new Error("The icons section is broken.");
      if (open !== -1 && open < close) { depth++; i = open + 4; }
      else { depth--; i = close + 6; }
    }
    return html.slice(0, start) + key + "\n" + inner + "    </div>" + html.slice(i);
  }

  function pageName() {
    if (FILE && FILE.indexOf("start2") === 0) return "start2";
    if (FILE && FILE.indexOf("start3") === 0) return "start3";
    return "start";
  }

  function applySavedLayout(layout) {
    var area = document.querySelector(".icons-area");
    if (!area || !layout || !layout.length) return;
    area.innerHTML = "";
    layout.forEach(function (row) {
      var div = document.createElement("div");
      div.className = "icon-row";
      (row.items || []).forEach(function (it) {
        var a = document.createElement("a");
        a.className = "icon-sq";
        a.href = it.href;
        a.title = it.title || "";
        var img = document.createElement("img");
        img.src = it.img;
        img.alt = it.title || it.label || "";
        a.appendChild(img);
        div.appendChild(a);
      });
      area.appendChild(div);
    });
    if (window.balanceStartIconRows) window.balanceStartIconRows();
  }

  function serializeLayout() {
    return Array.prototype.map.call(document.querySelectorAll(".icon-row"), function (row) {
      return {
        top: false,
        items: Array.prototype.map.call(row.querySelectorAll(".icon-sq"), function (a) {
          var img = a.querySelector("img");
          var src = img ? (img.getAttribute("src") || img.src) : "";
          try {
            var u = new URL(src, location.origin);
            if (u.origin === location.origin) src = u.pathname + u.search;
          } catch (e) {}
          return { href: a.href || a.getAttribute("href") || "", title: a.title || a.getAttribute("title") || "", img: src, label: null };
        })
      };
    }).filter(function (r) { return r.items.length; });
  }

  async function ensureLogin() {
    var page = pageName();
    var st = await fetch("/api/startlogin?page=" + encodeURIComponent(page), { credentials: "same-origin" })
      .then(function (r) { return r.json(); }).catch(function () { return {}; });
    if (st.loggedIn) return true;
    var pw = prompt("Owner password to save " + page + " layout:");
    if (!pw) return false;
    var res = await fetch("/api/startlogin", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page: page, password: pw })
    });
    if (!res.ok) {
      var err = await res.json().catch(function () { return {}; });
      throw new Error(err.error || "Login failed");
    }
    return true;
  }

  async function save() {
    var layout = serializeLayout();
    if (!layout.length) throw new Error("No icons to save.");
    var page = pageName();
    var body = JSON.stringify({ layout: layout });
    var res = await fetch("/api/startlayout?page=" + encodeURIComponent(page), {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: body
    });
    if (res.status === 403) {
      if (!(await ensureLogin())) throw new Error("Save cancelled.");
      res = await fetch("/api/startlayout?page=" + encodeURIComponent(page), {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: body
      });
    }
    if (!res.ok) {
      var err = await res.json().catch(function () { return {}; });
      throw new Error(err.error || ("Could not save (" + res.status + ")."));
    }
  }

  function setup() {
    document.body.classList.add("icon-edit");
    Array.prototype.forEach.call(document.querySelectorAll(".icon-sq"), arm);
    var area = document.querySelector(".icons-area");
    if (area) area.addEventListener("click", function (e) {
      if (e.target.closest(".icon-sq")) e.preventDefault();
    });
    document.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return;
      if (e.target.closest(".icon-dots, .icon-menu, .edits-complete, .icon-pick, .new-icon, .edit-bar")) return;
      var icon = e.target.closest(".icon-sq");
      if (!icon) return;
      e.preventDefault();
      dragging = icon;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    window.addEventListener("blur", cleanup);
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".icon-dots, .icon-menu")) closeMenu();
    });
    menu.addEventListener("click", function (e) {
      var act = e.target.getAttribute && e.target.getAttribute("data-act");
      var icon = menu._icon;
      closeMenu();
      if (!icon) return;
      if (act === "delete") deleteIcon(icon);
      if (act === "edit") editIcon(icon);
    });
    var done = document.createElement("button");
    done.type = "button";
    done.className = "edits-complete";
    done.textContent = "edits complete";
    done.addEventListener("click", function () {
      done.disabled = true;
      done.textContent = "saving\u2026";
      save().then(function () {
        done.textContent = "saved";
        location.href = HOME + (HOME.indexOf("?") < 0 ? "?" : "&") + "v=" + Date.now();
      }).catch(function (err) {
        done.disabled = false;
        done.textContent = "edits complete";
        alert(err.message || String(err));
      });
    });
    var add = document.createElement("button");
    add.type = "button";
    add.className = "new-icon";
    add.textContent = "new icon";
    add.addEventListener("click", function () {
      var url = askUrl("https://");
      if (!url) return;
      chooseImage(url).then(function (dataUrl) {
        if (!dataUrl) return;
        var name = "";
        try { name = new URL(url).hostname.replace(/^www\./, ""); } catch (e) {}
        placeNew(url, dataUrl, name);
      });
    });
    var bar = document.createElement("div");
    bar.className = "edit-bar";
    bar.appendChild(done);
    bar.appendChild(add);
    document.body.appendChild(bar);
    sortShortRows();
  }

  css();
  menu = document.createElement("div");
  menu.className = "icon-menu";
  menu.innerHTML = '<button type="button" data-act="edit">edit</button><button type="button" data-act="delete">delete</button>';
  document.body.appendChild(menu);
  fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/*";
  fileInput.style.display = "none";
  fileInput.addEventListener("change", function () {
    var file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!file || !pasteOn) return;
    var finish = pasteOn;
    blobToIcon(file).then(finish).catch(function (err) { alert(err.message); });
  });
  document.body.appendChild(fileInput);

  fetch("/api/startlayout?page=" + encodeURIComponent(pageName()), { credentials: "same-origin", cache: "no-store" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (data && data.layout && data.layout.length) applySavedLayout(data.layout);
    })
    .catch(function () {})
    .then(setup);
})();
