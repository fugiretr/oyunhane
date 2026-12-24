/* OYUNHANE sanal oyun dosya sistemi (sandbox içi)
   - Çok dosyalı ZIP paketlerini Service Worker'a ihtiyaç duymadan oynatır.
   - Her dosya için blob: URL üretir; HTML/CSS/JS içindeki göreli yolları
     sanal bir alan adına (https://<id>.game.oyunhane.invalid/) çevirir.
   - HTML belgesi, portalın sandbox'lı iframe'i içindeki host.html'de
     document.open/write ile yazılır; böylece opaque origin korunur. */
(function (global) {
    "use strict";

    var VIRTUAL_SUFFIX = ".game.oyunhane.invalid";
    var JS_TYPES = /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/i;

    var URL_ATTRS = {
        script: ["src"],
        link: ["href", "imagesrcset"],
        img: ["src", "srcset"],
        source: ["src", "srcset"],
        video: ["src", "poster"],
        audio: ["src"],
        track: ["src"],
        input: ["src"],
        embed: ["src"],
        object: ["data"],
        image: ["href", "xlink:href"],
        use: ["href", "xlink:href"],
        feimage: ["href", "xlink:href"]
    };

    function toBytes(data) {
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (data && ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        return new Uint8Array(0);
    }

    function extOf(path) {
        var base = String(path || "");
        base = base.slice(base.lastIndexOf("/") + 1);
        var dot = base.lastIndexOf(".");
        return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    }

    function isJsFile(file) {
        var type = String(file.type || "").split(";")[0].trim();
        return /^(?:m?js)$/.test(extOf(file.path)) || JS_TYPES.test(type);
    }

    function isCssFile(file) {
        var type = String(file.type || "").split(";")[0].trim().toLowerCase();
        return extOf(file.path) === "css" || type === "text/css";
    }

    /* ---- JavaScript modül yolu yeniden yazımı ---- */
    function skipQuoted(code, i, quote) {
        var n = code.length;
        i++;
        while (i < n) {
            if (code[i] === "\\") { i += 2; continue; }
            if (code[i] === quote) return i + 1;
            if (code[i] === "\n" || code[i] === "\r") return i;
            i++;
        }
        return n;
    }

    function skipBraced(code, i) {
        var n = code.length, depth = 1;
        while (i < n && depth > 0) {
            var c = code[i];
            if (c === "\\") { i += 2; continue; }
            if (c === '"' || c === "'") { i = skipQuoted(code, i, c); continue; }
            if (c === "`") { i = skipTemplate(code, i); continue; }
            if (c === "/" && code[i + 1] === "/") {
                i += 2;
                while (i < n && code[i] !== "\n" && code[i] !== "\r") i++;
                continue;
            }
            if (c === "/" && code[i + 1] === "*") {
                i += 2;
                while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
                i = Math.min(n, i + 2);
                continue;
            }
            if (c === "{") depth++;
            else if (c === "}") depth--;
            i++;
        }
        return i;
    }

    function skipTemplate(code, i) {
        var n = code.length;
        i++;
        while (i < n) {
            var c = code[i];
            if (c === "\\") { i += 2; continue; }
            if (c === "`") return i + 1;
            if (c === "$" && code[i + 1] === "{") { i = skipBraced(code, i + 2); continue; }
            i++;
        }
        return n;
    }

    function isIdStart(ch) {
        return /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127;
    }

    function isIdPart(ch) {
        return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
    }

    function tokenizeJs(code) {
        var tokens = [], i = 0, n = code.length, prev = null;
        function regexAllowed() {
            if (!prev) return true;
            if (prev.type === "id") {
                return /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(prev.value);
            }
            if (prev.type === "punct") return /[({[=,:;!&|?+\-*%^~<>]/.test(prev.value);
            return false;
        }
        while (i < n) {
            var ch = code[i];
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\ufeff") { i++; continue; }
            if (ch === "/" && code[i + 1] === "/") {
                i += 2;
                while (i < n && code[i] !== "\n" && code[i] !== "\r") i++;
                continue;
            }
            if (ch === "/" && code[i + 1] === "*") {
                i += 2;
                while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
                i = Math.min(n, i + 2);
                continue;
            }
            var start = i;
            if (ch === '"' || ch === "'") {
                i = skipQuoted(code, i, ch);
                var raw = code.slice(start, i);
                var closed = raw.length >= 2 && raw.charAt(raw.length - 1) === ch;
                tokens.push({
                    type: "str",
                    value: closed ? raw.slice(1, -1) : raw.slice(1),
                    raw: raw, start: start, end: i
                });
                prev = tokens[tokens.length - 1];
                continue;
            }
            if (ch === "`") {
                i = skipTemplate(code, i);
                tokens.push({ type: "template", raw: code.slice(start, i), start: start, end: i });
                prev = tokens[tokens.length - 1];
                continue;
            }
            if (ch === "/" && regexAllowed()) {
                var j = i + 1, inClass = false;
                while (j < n) {
                    var rc = code[j];
                    if (rc === "\\") { j += 2; continue; }
                    if (rc === "[") inClass = true;
                    else if (rc === "]") inClass = false;
                    else if (rc === "/" && !inClass) { j++; break; }
                    else if (rc === "\n" || rc === "\r") break;
                    j++;
                }
                while (j < n && /[A-Za-z]/.test(code[j])) j++;
                i = j;
                tokens.push({ type: "regex", raw: code.slice(start, i), start: start, end: i });
                prev = tokens[tokens.length - 1];
                continue;
            }
            if (isIdStart(ch)) {
                i++;
                while (i < n && isIdPart(code[i])) i++;
                var id = code.slice(start, i);
                tokens.push({ type: "id", value: id, raw: id, start: start, end: i });
                prev = tokens[tokens.length - 1];
                continue;
            }
            if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] || ""))) {
                i++;
                while (i < n && /[0-9A-Za-z_.]/.test(code[i])) i++;
                tokens.push({ type: "num", raw: code.slice(start, i), start: start, end: i });
                prev = tokens[tokens.length - 1];
                continue;
            }
            i++;
            tokens.push({ type: "punct", value: ch, raw: ch, start: start, end: i });
            prev = tokens[tokens.length - 1];
        }
        return tokens;
    }

    function createRuntime(options) {
        options = options || {};
        var id = String(options.id || "");
        if (!/^g[a-z0-9]{5,40}$/.test(id)) throw new Error("Oyun kimliği geçersiz.");
        var virtualOrigin = "https://" + id + VIRTUAL_SUFFIX;
        var baseHref = virtualOrigin + "/";
        var runtimeUrl = String(options.runtimeUrl || "");

        var fileMap = Object.create(null);
        var fileOrder = [];
        (options.files || []).forEach(function (f) {
            if (!f || !f.path) return;
            var path = String(f.path).replace(/^\/+/, "");
            if (!path) return;
            fileMap[path] = {
                path: path,
                type: String(f.type || "application/octet-stream"),
                data: toBytes(f.data)
            };
            fileOrder.push(path);
        });

        var entryPath = String(options.entry || "index.html").replace(/^\/+/, "");
        var decoder = new TextDecoder("utf-8");
        var encoder = new TextEncoder();

        function encodePath(path) {
            return String(path).split("/").map(encodeURIComponent).join("/");
        }

        function virtualUrlForPath(path) {
            return baseHref + encodePath(String(path || "").replace(/^\/+/, ""));
        }

        function dirUrlForPath(path) {
            var parts = String(path || "").split("/");
            parts.pop();
            if (!parts.length) return baseHref;
            return baseHref + parts.map(encodeURIComponent).join("/") + "/";
        }

        var defaultBase = dirUrlForPath(entryPath);

        function decodeVirtualPath(urlObj) {
            var raw = urlObj.pathname.replace(/^\/+/, "");
            var p;
            try { p = decodeURIComponent(raw); } catch (e) { p = raw; }
            if (!p || p.charAt(p.length - 1) === "/") p += "index.html";
            return p;
        }

        function lookup(input, base) {
            if (input == null) return null;
            var s = String(input).trim();
            if (!s) return null;
            if (/^(?:data:|blob:|javascript:|about:|mailto:|tel:|sms:|#)/i.test(s)) return null;
            var u;
            try { u = new URL(s, base || defaultBase); } catch (e) { return null; }
            if (u.origin !== virtualOrigin) return null;
            var path = decodeVirtualPath(u);
            var f = fileMap[path];
            if (!f) return { found: false, path: path, hash: u.hash };
            return { found: true, path: path, type: f.type, data: f.data, hash: u.hash };
        }

        function mapCssSpec(spec, base) {
            var s = String(spec == null ? "" : spec).trim();
            if (!s || s.charAt(0) === "#") return null;
            if (/^(?:data:|blob:|javascript:|about:)/i.test(s)) return null;
            var mapped = blobFor(s, base);
            return mapped || null;
        }

        function rewriteCss(css, base) {
            if (css == null) return css;
            return String(css).replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, function (m, dq, sq, bare) {
                var spec = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
                var mapped = mapCssSpec(spec, base || defaultBase);
                if (!mapped) return m;
                return 'url("' + mapped.replace(/"/g, '\\"') + '")';
            }).replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, function (m, dq, sq) {
                var spec = dq !== undefined ? dq : sq;
                var mapped = mapCssSpec(spec, base || defaultBase);
                if (!mapped) return m;
                return '@import "' + mapped.replace(/"/g, '\\"') + '"';
            });
        }

        function rewriteJsSource(code, fileVirtualUrl) {
            code = String(code || "");
            function mapSpecifier(spec) {
                if (!spec) return null;
                var s = String(spec);
                if (s.charAt(0) === "#") return null;
                if (/^(?:data:|blob:|mailto:|javascript:|tel:)/i.test(s)) return null;
                if (/^https?:/i.test(s)) {
                    var abs;
                    try { abs = new URL(s); } catch (e) { return null; }
                    if (abs.origin !== virtualOrigin) return null;
                    return virtualUrlForPath(decodeVirtualPath(abs));
                }
                if (s.charAt(0) !== "." && s.charAt(0) !== "/") return null;
                var u;
                try { u = new URL(s, fileVirtualUrl); } catch (e) { return null; }
                if (u.origin !== virtualOrigin) return null;
                return virtualUrlForPath(decodeVirtualPath(u));
            }

            var tokens = tokenizeJs(code);
            var edits = [];
            for (var i = 0; i < tokens.length; i++) {
                var t = tokens[i];
                if (t.type === "id" && t.value === "import" && !(i > 0 && tokens[i - 1].value === ".")) {
                    var n1 = tokens[i + 1], n2 = tokens[i + 2], n3 = tokens[i + 3], n4 = tokens[i + 4];
                    if (n1 && n1.value === "." && n2 && n2.value === "meta" && n3 && n3.value === "." && n4 && n4.value === "url") {
                        edits.push({ start: t.start, end: n4.end, text: JSON.stringify(fileVirtualUrl) });
                        i += 4;
                        continue;
                    }
                    if (n1 && n1.value === "(" && n2 && n2.type === "str") {
                        var m1 = mapSpecifier(n2.value);
                        if (m1) edits.push({ start: n2.start, end: n2.end, text: JSON.stringify(m1) });
                        continue;
                    }
                    if (n1 && n1.type === "str") {
                        var m2 = mapSpecifier(n1.value);
                        if (m2) edits.push({ start: n1.start, end: n1.end, text: JSON.stringify(m2) });
                        continue;
                    }
                }
                if (t.type === "id" && t.value === "from" && !(i > 0 && tokens[i - 1].value === ".")) {
                    var ns = tokens[i + 1];
                    if (ns && ns.type === "str") {
                        var m3 = mapSpecifier(ns.value);
                        if (m3) edits.push({ start: ns.start, end: ns.end, text: JSON.stringify(m3) });
                    }
                }
            }
            if (!edits.length) return code;
            edits.sort(function (a, b) { return b.start - a.start; });
            var out = code;
            for (var e = 0; e < edits.length; e++) {
                var ed = edits[e];
                out = out.slice(0, ed.start) + ed.text + out.slice(ed.end);
            }
            return out;
        }

        var rawUrls = Object.create(null);
        var jsUrls = Object.create(null);
        var cssUrls = Object.create(null);
        var cssBuilding = Object.create(null);
        var blobVirtual = Object.create(null);

        function blobUrlFor(file, blob) {
            var url = URL.createObjectURL(blob);
            blobVirtual[url] = virtualUrlForPath(file.path);
            return url;
        }

        function rawBlobUrl(file) {
            if (!file) return null;
            if (!rawUrls[file.path]) {
                rawUrls[file.path] = blobUrlFor(file, new Blob([file.data], { type: file.type || "application/octet-stream" }));
            }
            return rawUrls[file.path];
        }

        function jsBlobUrl(file) {
            if (!file) return null;
            if (!jsUrls[file.path]) {
                var source = decoder.decode(file.data);
                var rewritten = rewriteJsSource(source, virtualUrlForPath(file.path));
                jsUrls[file.path] = blobUrlFor(file, new Blob([rewritten], { type: "text/javascript; charset=utf-8" }));
            }
            return jsUrls[file.path];
        }

        function cssBlobUrl(file) {
            if (!file) return null;
            if (cssUrls[file.path]) return cssUrls[file.path];
            if (cssBuilding[file.path]) return rawBlobUrl(file);
            cssBuilding[file.path] = true;
            try {
                var source = decoder.decode(file.data);
                var rewritten = rewriteCss(source, virtualUrlForPath(file.path));
                cssUrls[file.path] = blobUrlFor(file, new Blob([rewritten], { type: "text/css; charset=utf-8" }));
            } finally {
                delete cssBuilding[file.path];
            }
            return cssUrls[file.path];
        }

        function virtualUrlForBlob(url) {
            var s = String(url || "");
            if (blobVirtual[s]) return blobVirtual[s];
            var hashAt = s.indexOf("#");
            if (hashAt > 0 && blobVirtual[s.slice(0, hashAt)]) {
                return blobVirtual[s.slice(0, hashAt)] + s.slice(hashAt);
            }
            return null;
        }

        function blobUrlForPath(path, kind) {
            var file = fileMap[path];
            if (!file) return null;
            if (kind === "raw") return rawBlobUrl(file);
            if (kind === "js" || (!kind && isJsFile(file))) return jsBlobUrl(file);
            if (kind === "css" || (!kind && isCssFile(file))) return cssBlobUrl(file);
            return rawBlobUrl(file);
        }

        function blobFor(input, base, kind) {
            var info = lookup(input, base);
            if (!info || !info.found) return null;
            var url = blobUrlForPath(info.path, kind);
            if (!url) return null;
            if (info.hash) url += info.hash;
            return url;
        }

        function buildImportMap(extraImports, extraScopes) {
            var imports = {};
            var scopes = {};
            var k;
            if (extraImports && typeof extraImports === "object") {
                for (k in extraImports) if (Object.prototype.hasOwnProperty.call(extraImports, k)) imports[k] = extraImports[k];
            }
            if (extraScopes && typeof extraScopes === "object") {
                for (k in extraScopes) if (Object.prototype.hasOwnProperty.call(extraScopes, k)) scopes[k] = extraScopes[k];
            }
            for (var i = 0; i < fileOrder.length; i++) {
                var file = fileMap[fileOrder[i]];
                if (isJsFile(file)) imports[virtualUrlForPath(file.path)] = jsBlobUrl(file);
                else if (isCssFile(file)) imports[virtualUrlForPath(file.path)] = cssBlobUrl(file);
                else if (!/^(?:text\/html|application\/xhtml\+xml)/i.test(String(file.type || ""))) {
                    imports[virtualUrlForPath(file.path)] = rawBlobUrl(file);
                }
            }
            var map = { imports: imports };
            if (Object.keys(scopes).length) map.scopes = scopes;
            return map;
        }

        function mapSrcset(value, base) {
            var s = String(value || "");
            var out = [], i = 0, n = s.length, changed = false;
            while (i < n) {
                while (i < n && /[\s,]/.test(s[i])) i++;
                if (i >= n) break;
                var start = i;
                while (i < n && !/\s/.test(s[i])) i++;
                var url = s.slice(start, i);
                var trailingCommas = 0;
                while (url.length && url.charAt(url.length - 1) === ",") {
                    url = url.slice(0, -1);
                    trailingCommas++;
                }
                var desc = "";
                if (!trailingCommas) {
                    while (i < n && /\s/.test(s[i])) i++;
                    var descStart = i;
                    while (i < n && s[i] !== ",") i++;
                    desc = s.slice(descStart, i).trim();
                    if (s[i] === ",") i++;
                }
                if (!url) {
                    if (desc) out.push(desc);
                    continue;
                }
                var mapped = blobFor(url, base);
                if (mapped) { url = mapped; changed = true; }
                out.push(url + (desc ? " " + desc : ""));
            }
            return changed ? out.join(", ") : null;
        }

        function transformHtml(htmlText, entry) {
            var doc = new DOMParser().parseFromString(String(htmlText || ""), "text/html");
            var head = doc.head;
            if (!head) {
                head = doc.createElement("head");
                doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
            }
            var docBase = dirUrlForPath(entry);
            var extraImports = {}, extraScopes = {};

            function mapImportKey(key, base) {
                if (typeof key !== "string" || !key) return key;
                if (key.charAt(0) === "." || key.charAt(0) === "/") {
                    try {
                        var u = new URL(key, base);
                        if (u.origin === virtualOrigin) return u.href;
                    } catch (e) {}
                }
                return key;
            }

            function mapImportAddress(value, base) {
                if (typeof value !== "string" || !value) return value;
                var mapped = blobFor(value, base);
                return mapped || value;
            }

            var importMaps = doc.querySelectorAll('script[type="importmap" i]');
            for (var im = 0; im < importMaps.length; im++) {
                var mapScript = importMaps[im];
                try {
                    var parsed = JSON.parse(mapScript.textContent || "{}");
                    if (parsed && typeof parsed === "object") {
                        var ik;
                        if (parsed.imports && typeof parsed.imports === "object") {
                            for (ik in parsed.imports) if (Object.prototype.hasOwnProperty.call(parsed.imports, ik)) {
                                var importKey = mapImportKey(ik, docBase);
                                extraImports[importKey] = mapImportAddress(parsed.imports[ik], docBase);
                            }
                        }
                        if (parsed.scopes && typeof parsed.scopes === "object") {
                            for (ik in parsed.scopes) if (Object.prototype.hasOwnProperty.call(parsed.scopes, ik)) {
                                var scopeKey = mapImportKey(ik, docBase);
                                var srcScope = parsed.scopes[ik];
                                var dstScope = {};
                                if (srcScope && typeof srcScope === "object") {
                                    for (var sk in srcScope) if (Object.prototype.hasOwnProperty.call(srcScope, sk)) {
                                        var sKey = mapImportKey(sk, docBase);
                                        dstScope[sKey] = mapImportAddress(srcScope[sk], docBase);
                                    }
                                }
                                extraScopes[scopeKey] = dstScope;
                            }
                        }
                    }
                } catch (e) {}
                mapScript.remove();
            }

            var bases = doc.querySelectorAll("base");
            for (var b = 0; b < bases.length; b++) bases[b].remove();

            /* Oyunun kendi CSP meta etiketi, sanal blob modüllerimizi engellemesin;
               güvenlik zaten portalın sandbox iframe'iyle sağlanıyor. */
            var cspMetas = doc.querySelectorAll('meta[http-equiv]');
            for (var cm = 0; cm < cspMetas.length; cm++) {
                var he = String(cspMetas[cm].getAttribute("http-equiv") || "").trim().toLowerCase();
                if (he === "content-security-policy" || he === "content-security-policy-report-only") cspMetas[cm].remove();
            }

            var all = doc.querySelectorAll("*");
            for (var idx = 0; idx < all.length; idx++) {
                var el = all[idx];
                var tag = el.tagName ? el.tagName.toLowerCase() : "";

                if (el.hasAttribute("style")) {
                    el.setAttribute("style", rewriteCss(el.getAttribute("style"), docBase));
                }
                if (el.hasAttribute("background")) {
                    var bg = blobFor(el.getAttribute("background"), docBase);
                    if (bg) el.setAttribute("background", bg);
                }

                var attrs = URL_ATTRS[tag];
                if (attrs) {
                    for (var a = 0; a < attrs.length; a++) {
                        var attr = attrs[a];
                        if (!el.hasAttribute(attr)) continue;
                        var val = el.getAttribute(attr);
                        var newVal;
                        if (attr === "srcset" || attr === "imagesrcset") newVal = mapSrcset(val, docBase);
                        else newVal = blobFor(val, docBase);
                        if (newVal && newVal !== val) {
                            el.setAttribute(attr, newVal);
                            if (el.hasAttribute("integrity")) el.removeAttribute("integrity");
                            if (el.hasAttribute("crossorigin")) el.removeAttribute("crossorigin");
                        }
                    }
                }

                if (tag === "style") {
                    el.textContent = rewriteCss(el.textContent || "", docBase);
                }
                if (tag === "script") {
                    var type = (el.getAttribute("type") || "").trim().toLowerCase();
                    if (!el.hasAttribute("src")) {
                        if (type === "" || type === "module" || JS_TYPES.test(type)) {
                            el.textContent = rewriteJsSource(el.textContent || "", virtualUrlForPath(entry));
                        }
                    }
                }
            }

            var baseEl = doc.createElement("base");
            baseEl.setAttribute("href", docBase);

            var mapEl = doc.createElement("script");
            mapEl.setAttribute("type", "importmap");
            mapEl.textContent = JSON.stringify(buildImportMap(extraImports, extraScopes));

            var runtimeEl = doc.createElement("script");
            runtimeEl.setAttribute("src", runtimeUrl);
            runtimeEl.setAttribute("data-oyunhane", "runtime");

            head.insertBefore(runtimeEl, head.firstChild);
            head.insertBefore(mapEl, head.firstChild);
            head.insertBefore(baseEl, head.firstChild);

            return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
        }

        function prepareHtml(entry) {
            var entryPath2 = String(entry || entryPath || "index.html").replace(/^\/+/, "");
            var file = fileMap[entryPath2];
            if (!file) throw new Error("Oyun giriş dosyası bulunamadı.");
            if (isJsFile(file) || isCssFile(file)) throw new Error("Oyun giriş dosyası HTML değil.");
            return transformHtml(decoder.decode(file.data), entryPath2);
        }

        var runtime = {
            id: id,
            title: String(options.title || ""),
            virtualOrigin: virtualOrigin,
            baseHref: baseHref,
            defaultBase: defaultBase,
            entry: entryPath,
            runtimeUrl: runtimeUrl,
            virtualUrlForPath: virtualUrlForPath,
            dirUrlForPath: dirUrlForPath,
            lookup: lookup,
            blobFor: blobFor,
            virtualUrlForBlob: virtualUrlForBlob,
            rawBlobUrl: function (path) {
                var f = fileMap[String(path || "").replace(/^\/+/, "")];
                return f ? rawBlobUrl(f) : null;
            },
            rewriteCss: rewriteCss,
            rewriteJsSource: rewriteJsSource,
            buildImportMap: buildImportMap,
            prepareHtml: function () { return prepareHtml(entryPath); }
        };
        return runtime;
    }

    global.OyunhaneVFS = {
        createRuntime: createRuntime,
        VIRTUAL_SUFFIX: VIRTUAL_SUFFIX
    };
})(window);
