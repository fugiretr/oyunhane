/* OYUNHANE sanal oyun çalışma zamanı (sandbox içi)
   - HTML belgesine host tarafından en başta enjekte edilir; fetch/XHR,
     DOM kaynak adresleri, CSS url() ve modül importları sanal dosyalara
     (blob: URL) yönlendirilir.
   - localStorage/sessionStorage/cookie gibi opaque origin'de engellenen
     basit depoları bellekte taklit eder. */
(function (global) {
    "use strict";

    function install(cfg) {
        if (!cfg || global.__oyunhaneRuntimeInstalled) return;
        global.__oyunhaneRuntimeInstalled = true;

        var decoder = new TextDecoder("utf-8");
        var encoder = new TextEncoder();
        var defaultBase = cfg.defaultBase || cfg.baseHref || (global.document && global.document.baseURI) || global.location.href;

        function mapUrl(value, base) {
            if (value == null) return value;
            var s = String(value).trim();
            if (!s) return value;
            var mapped = cfg.blobFor(s, base || defaultBase);
            if (mapped) return mapped;
            return value;
        }

        function unmapUrl(value) {
            if (typeof value !== "string" || value.indexOf("blob:") !== 0 || typeof cfg.virtualUrlForBlob !== "function") return value;
            var v = cfg.virtualUrlForBlob(value);
            return v || value;
        }

        function unmapText(text) {
            var s = String(text);
            if (s.indexOf("blob:") === -1) return text;
            return s.replace(/blob:[^\s,)"']+/g, function (m) {
                return unmapUrl(m);
            });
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
                var mapped = cfg.blobFor(url, base || defaultBase);
                if (mapped) { url = mapped; changed = true; }
                out.push(url + (desc ? " " + desc : ""));
            }
            return changed ? out.join(", ") : null;
        }

        function makeStorage() {
            var m = {};
            return {
                getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
                setItem: function (k, v) { m[String(k)] = String(v); },
                removeItem: function (k) { delete m[String(k)]; },
                clear: function () { m = {}; },
                key: function (i) { var ks = Object.keys(m); return i >= 0 && i < ks.length ? ks[i] : null; },
                get length() { return Object.keys(m).length; }
            };
        }

        /* ---- localStorage / sessionStorage ---- */
        (function () {
            var names = ["localStorage", "sessionStorage"];
            for (var i = 0; i < names.length; i++) {
                var name = names[i], ok = false, native = null;
                try {
                    native = global[name];
                    if (native) { native.getItem("__oyunhane_probe__"); ok = true; }
                } catch (e) { ok = false; }
                if (!ok) {
                    try {
                        Object.defineProperty(global, name, { configurable: true, enumerable: true, value: makeStorage() });
                    } catch (e2) {
                        try { global[name] = makeStorage(); } catch (e3) {}
                    }
                }
            }
        })();

        /* ---- indexedDB erişimi hata veriyorsa erişilemez olsun ---- */
        try {
            var _idb = global.indexedDB;
            if (_idb && typeof _idb.open !== "function") { /* dokunma */ }
        } catch (e) {
            try { Object.defineProperty(global, "indexedDB", { configurable: true, enumerable: false, value: undefined }); } catch (e2) {}
        }

        /* ---- document.cookie (bellek içi) ---- */
        try {
            var jar = {};
            Object.defineProperty(global.Document.prototype, "cookie", {
                configurable: true,
                enumerable: true,
                get: function () {
                    var out = [];
                    for (var k in jar) if (Object.prototype.hasOwnProperty.call(jar, k)) out.push(k + "=" + jar[k]);
                    return out.join("; ");
                },
                set: function (v) {
                    var parts = String(v).split(";");
                    var pair = parts.shift() || "";
                    var eq = pair.indexOf("=");
                    var name = (eq < 0 ? "" : pair.slice(0, eq)).trim();
                    var value = (eq < 0 ? pair : pair.slice(eq + 1)).trim();
                    if (!name) return;
                    var expired = false;
                    for (var i = 0; i < parts.length; i++) {
                        var p = parts[i].trim();
                        var me = /^expires\s*=\s*(.+)$/i.exec(p);
                        if (me) {
                            var t = Date.parse(me[1]);
                            if (!isNaN(t) && t <= Date.now()) expired = true;
                        }
                        var ma = /^max-age\s*=\s*(-?\d+)$/i.exec(p);
                        if (ma && Number(ma[1]) <= 0) expired = true;
                    }
                    if (expired) delete jar[name];
                    else jar[name] = value;
                }
            });
        } catch (e) {}

        /* ---- history.pushState / replaceState (opaque origin'de sessizce yut) ---- */
        try {
            if (global.history) {
                var origPush = global.history.pushState;
                var origReplace = global.history.replaceState;
                if (typeof origPush === "function") {
                    global.history.pushState = function () {
                        try { return origPush.apply(global.history, arguments); } catch (e) {}
                    };
                }
                if (typeof origReplace === "function") {
                    global.history.replaceState = function () {
                        try { return origReplace.apply(global.history, arguments); } catch (e) {}
                    };
                }
            }
        } catch (e) {}

        /* ---- fetch ---- */
        try {
            var origFetch = global.fetch ? global.fetch.bind(global) : null;
            if (origFetch) {
                global.fetch = function (input, init) {
                    var urlStr;
                    if (typeof input === "string") urlStr = input;
                    else if (input instanceof URL) urlStr = input.href;
                    else if (input && typeof input.url === "string") urlStr = input.url;
                    else urlStr = String(input);

                    var info = cfg.lookup(urlStr);
                    if (info) {
                        var method = (init && init.method) || (input && input.method) || "GET";
                        method = String(method).toUpperCase();
                        var baseHeaders = { "Access-Control-Allow-Origin": "*" };
                        if (method !== "GET" && method !== "HEAD") {
                            return Promise.resolve(new Response("Bu sanal dosya salt okunurdur.", {
                                status: 405,
                                statusText: "Method Not Allowed",
                                headers: Object.assign({ "Content-Type": "text/plain; charset=utf-8", "Allow": "GET, HEAD" }, baseHeaders)
                            }));
                        }
                        if (!info.found) {
                            return Promise.resolve(new Response("Dosya bulunamadı: " + info.path, {
                                status: 404,
                                statusText: "Not Found",
                                headers: Object.assign({ "Content-Type": "text/plain; charset=utf-8" }, baseHeaders)
                            }));
                        }
                        var bytes = info.data;
                        var headers = Object.assign({
                            "Content-Type": info.type || "application/octet-stream",
                            "Content-Length": String(bytes.byteLength)
                        }, baseHeaders);
                        if (method === "HEAD") {
                            return Promise.resolve(new Response(null, { status: 200, headers: headers }));
                        }
                        return Promise.resolve(new Response(bytes, { status: 200, headers: headers }));
                    }
                    return origFetch(input, init);
                };
            }
        } catch (e) {}

        /* ---- XMLHttpRequest ---- */
        try {
            if (global.XMLHttpRequest && global.XMLHttpRequest.prototype) {
                var xhrProto = global.XMLHttpRequest.prototype;
                var origOpen = xhrProto.open;
                if (typeof origOpen === "function") {
                    xhrProto.open = function (method, url) {
                        var args = Array.prototype.slice.call(arguments);
                        var verb = String(method || "GET").toUpperCase();
                        if ((verb === "GET" || verb === "HEAD") && url != null) {
                            var mapped = cfg.blobFor(typeof url === "string" ? url : (url.href || String(url)), defaultBase);
                            if (mapped) args[1] = mapped;
                        }
                        return origOpen.apply(this, args);
                    };
                }
            }
        } catch (e) {}

        /* ---- URL öznitelikleri ---- */
        var ATTR_LIST = {
            script: { src: 1 },
            link: { href: 1, imagesrcset: 1 },
            img: { src: 1, srcset: 1 },
            source: { src: 1, srcset: 1 },
            video: { src: 1, poster: 1 },
            audio: { src: 1 },
            track: { src: 1 },
            input: { src: 1 },
            embed: { src: 1 },
            object: { data: 1 },
            image: { href: 1, "xlink:href": 1 },
            use: { href: 1, "xlink:href": 1 },
            feimage: { href: 1, "xlink:href": 1 }
        };

        function attrNeedsMap(tag, name) {
            var m = ATTR_LIST[tag];
            return !!(m && m[name]);
        }

        function mapAttrValue(tag, attr, value, base) {
            if (value == null) return value;
            if (attr === "style") return cfg.rewriteCss(String(value), base || defaultBase);
            if (!attrNeedsMap(tag, attr)) return value;
            if (attr === "srcset" || attr === "imagesrcset") {
                var ms = mapSrcset(String(value), base || defaultBase);
                return ms === null ? value : ms;
            }
            return mapUrl(value, base);
        }

        try {
            var origSetAttribute = global.Element.prototype.setAttribute;
            global.Element.prototype.setAttribute = function (name, value) {
                var lower = String(name).toLowerCase();
                var tag = this.tagName ? this.tagName.toLowerCase() : "";
                if (lower === "style" && value != null) {
                    value = cfg.rewriteCss(String(value), defaultBase);
                } else if (attrNeedsMap(tag, lower) && value != null) {
                    value = mapAttrValue(tag, lower, value, defaultBase);
                }
                return origSetAttribute.call(this, name, value);
            };
        } catch (e) {}

        try {
            if (global.Element.prototype.setAttributeNS) {
                var origSetNS = global.Element.prototype.setAttributeNS;
                global.Element.prototype.setAttributeNS = function (ns, name, value) {
                    var lower = String(name).toLowerCase();
                    var local = lower.indexOf(":") >= 0 ? lower.slice(lower.indexOf(":") + 1) : lower;
                    var tag = this.tagName ? this.tagName.toLowerCase() : "";
                    if ((local === "href" || local === "style") && value != null) {
                        if (local === "style") value = cfg.rewriteCss(String(value), defaultBase);
                        else if (attrNeedsMap(tag, "href") || attrNeedsMap(tag, "xlink:href")) value = mapUrl(value, defaultBase);
                    }
                    return origSetNS.call(this, ns, name, value);
                };
            }
        } catch (e) {}

        function wrapProp(protoName, prop, kind) {
            try {
                var ctor = global[protoName];
                if (!ctor || !ctor.prototype) return;
                var proto = ctor.prototype;
                var d = Object.getOwnPropertyDescriptor(proto, prop);
                if (!d || typeof d.set !== "function") return;
                Object.defineProperty(proto, prop, {
                    configurable: true,
                    enumerable: d.enumerable,
                    get: typeof d.get === "function" ? function () {
                        var v = d.get.call(this);
                        return kind === "srcset" ? unmapText(v) : unmapUrl(v);
                    } : d.get,
                    set: function (v) {
                        var nv = v;
                        if (v != null) {
                            if (kind === "srcset") {
                                var ms = mapSrcset(String(v), defaultBase);
                                if (ms !== null) nv = ms;
                            } else if (kind === "css") {
                                nv = cfg.rewriteCss(String(v), defaultBase);
                            } else {
                                nv = mapUrl(String(v), defaultBase);
                            }
                        }
                        return d.set.call(this, nv);
                    }
                });
            } catch (e) {}
        }

        wrapProp("HTMLImageElement", "src");
        wrapProp("HTMLImageElement", "srcset", "srcset");
        wrapProp("HTMLScriptElement", "src");
        wrapProp("HTMLLinkElement", "href");
        wrapProp("HTMLLinkElement", "imageSrcset", "srcset");
        wrapProp("HTMLMediaElement", "src");
        wrapProp("HTMLSourceElement", "src");
        wrapProp("HTMLSourceElement", "srcset", "srcset");
        wrapProp("HTMLTrackElement", "src");
        wrapProp("HTMLInputElement", "src");
        wrapProp("HTMLEmbedElement", "src");
        wrapProp("HTMLObjectElement", "data");
        wrapProp("HTMLVideoElement", "poster");

        /* ---- CSSStyleDeclaration / CSSStyleSheet ---- */
        try {
            var csProto = global.CSSStyleDeclaration && global.CSSStyleDeclaration.prototype;
            if (csProto) {
                var cssTextDesc = Object.getOwnPropertyDescriptor(csProto, "cssText");
                if (cssTextDesc && typeof cssTextDesc.set === "function") {
                    Object.defineProperty(csProto, "cssText", {
                        configurable: true,
                        enumerable: cssTextDesc.enumerable,
                        get: cssTextDesc.get,
                        set: function (v) {
                            return cssTextDesc.set.call(this, v == null ? v : cfg.rewriteCss(String(v), defaultBase));
                        }
                    });
                }
                var origSetProperty = csProto.setProperty;
                if (typeof origSetProperty === "function") {
                    csProto.setProperty = function (prop, value, priority) {
                        if (value != null) value = cfg.rewriteCss(String(value), defaultBase);
                        return origSetProperty.call(this, prop, value, priority);
                    };
                }
                ["background", "backgroundImage", "borderImage", "borderImageSource", "listStyle", "listStyleImage", "mask", "maskImage", "webkitMaskImage"].forEach(function (prop) {
                    var pd = Object.getOwnPropertyDescriptor(csProto, prop);
                    if (pd && typeof pd.set === "function") {
                        Object.defineProperty(csProto, prop, {
                            configurable: true,
                            enumerable: pd.enumerable,
                            get: pd.get,
                            set: function (v) {
                                return pd.set.call(this, v == null ? v : cfg.rewriteCss(String(v), defaultBase));
                            }
                        });
                    }
                });
            }
        } catch (e) {}

        try {
            var sheetProto = global.CSSStyleSheet && global.CSSStyleSheet.prototype;
            if (sheetProto) {
                if (typeof sheetProto.insertRule === "function") {
                    var origInsert = sheetProto.insertRule;
                    sheetProto.insertRule = function (rule, index) {
                        return origInsert.call(this, cfg.rewriteCss(String(rule), defaultBase), index);
                    };
                }
                if (typeof sheetProto.replaceSync === "function") {
                    var origReplaceSync = sheetProto.replaceSync;
                    sheetProto.replaceSync = function (text) {
                        return origReplaceSync.call(this, cfg.rewriteCss(String(text), defaultBase));
                    };
                }
                if (typeof sheetProto.replace === "function") {
                    var origReplaceCss = sheetProto.replace;
                    sheetProto.replace = function (text) {
                        return origReplaceCss.call(this, Promise.resolve(cfg.rewriteCss(String(text), defaultBase)));
                    };
                }
            }
        } catch (e) {}

        try {
            if (global.HTMLStyleElement && global.Node && global.Node.prototype) {
                var tcDesc = Object.getOwnPropertyDescriptor(global.Node.prototype, "textContent");
                if (tcDesc && typeof tcDesc.set === "function") {
                    Object.defineProperty(global.HTMLStyleElement.prototype, "textContent", {
                        configurable: true,
                        enumerable: tcDesc.enumerable,
                        get: tcDesc.get,
                        set: function (v) {
                            return tcDesc.set.call(this, v == null ? v : cfg.rewriteCss(String(v), defaultBase));
                        }
                    });
                }
                if (global.Element && global.Element.prototype) {
                    var ihDesc = Object.getOwnPropertyDescriptor(global.Element.prototype, "innerHTML");
                    if (ihDesc && typeof ihDesc.set === "function") {
                        Object.defineProperty(global.HTMLStyleElement.prototype, "innerHTML", {
                            configurable: true,
                            enumerable: ihDesc.enumerable,
                            get: ihDesc.get,
                            set: function (v) {
                                return ihDesc.set.call(this, v == null ? v : cfg.rewriteCss(String(v), defaultBase));
                            }
                        });
                    }
                }
            }
        } catch (e) {}

        /* ---- Audio yapıcısı ---- */
        try {
            if (global.Audio) {
                var OrigAudio = global.Audio;
                var PatchedAudio = function Audio(src) {
                    var a = new OrigAudio();
                    if (src !== undefined) a.src = src;
                    return a;
                };
                PatchedAudio.prototype = OrigAudio.prototype;
                try { Object.setPrototypeOf(PatchedAudio, OrigAudio); } catch (e) {}
                global.Audio = PatchedAudio;
            }
        } catch (e) {}

        /* ---- Worker: kaynak JS'yi blob URL'ye çevir ---- */
        try {
            if (global.Worker) {
                var OrigWorker = global.Worker;
                var PatchedWorker = function Worker(url, options) {
                    var mapped = cfg.blobFor(url != null ? (typeof url === "string" ? url : (url.href || String(url))) : url, defaultBase, "raw");
                    return new OrigWorker(mapped || url, options);
                };
                PatchedWorker.prototype = OrigWorker.prototype;
                try { Object.setPrototypeOf(PatchedWorker, OrigWorker); } catch (e) {}
                global.Worker = PatchedWorker;
            }
        } catch (e) {}
    }

    global.OyunhaneRuntime = { install: install };
    if (global.__OYUNHANE_RUNTIME__) {
        install(global.__OYUNHANE_RUNTIME__);
    }
})(window);
