/* OYUNHANE oyun paketi yardımcıları
   - Tek HTML / tek SWF: eski yöntemle (html alanı, sandbox'lı srcdoc) oynatılır.
   - Çok dosyalı oyunlar: ZIP, 3 MiB'lık parçaların base64'ü olarak saklanır,
     tarayıcıda açılır ve player/host.html içindeki sanal dosya sistemiyle
     (blob: URL + import map) sandbox'lı iframe'de oynatılır.
   - ZIP içindeki .exe/.bat/.dll gibi çalıştırılabilir dosyalar reddedilir. */
(function (global) {
    "use strict";

    var MAX_ZIP_BYTES = 40 * 1024 * 1024;
    var MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
    var MAX_FILES = 3000;
    // 3 MiB ham veri = 4 MiB base64; her parça Firebase'in 10 MB metin sınırının altında kalır.
    var CHUNK_BYTES = 3 * 1024 * 1024;
    var MAX_CHUNK_CHARS = 5000000;
    var GAME_ID_RE = /^g[a-z0-9]{5,40}$/;

    var BLOCKED_EXTENSIONS = {
        exe: 1, msi: 1, msp: 1, msu: 1, bat: 1, cmd: 1, com: 1, scr: 1, pif: 1,
        ps1: 1, psm1: 1, vbs: 1, vbe: 1, hta: 1, lnk: 1, dll: 1, sys: 1,
        cpl: 1, reg: 1, wsf: 1, wsh: 1, gadget: 1, jar: 1, apk: 1, app: 1, dmg: 1,
        iso: 1, deb: 1, rpm: 1
    };

    var MIME_TYPES = {
        html: "text/html; charset=utf-8",
        htm: "text/html; charset=utf-8",
        xhtml: "application/xhtml+xml; charset=utf-8",
        js: "text/javascript; charset=utf-8",
        mjs: "text/javascript; charset=utf-8",
        css: "text/css; charset=utf-8",
        json: "application/json; charset=utf-8",
        map: "application/json; charset=utf-8",
        txt: "text/plain; charset=utf-8",
        csv: "text/csv; charset=utf-8",
        xml: "application/xml; charset=utf-8",
        svg: "image/svg+xml",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        avif: "image/avif",
        bmp: "image/bmp",
        ico: "image/x-icon",
        mp3: "audio/mpeg",
        ogg: "audio/ogg",
        oga: "audio/ogg",
        opus: "audio/ogg",
        wav: "audio/wav",
        m4a: "audio/mp4",
        aac: "audio/aac",
        flac: "audio/flac",
        mp4: "video/mp4",
        webm: "video/webm",
        ogv: "video/ogg",
        wasm: "application/wasm",
        swf: "application/x-shockwave-flash",
        woff: "font/woff",
        woff2: "font/woff2",
        ttf: "font/ttf",
        otf: "font/otf",
        eot: "application/vnd.ms-fontobject",
        fnt: "text/plain; charset=utf-8",
        atlas: "text/plain; charset=utf-8",
        plist: "application/xml; charset=utf-8",
        vtt: "text/vtt; charset=utf-8",
        srt: "text/plain; charset=utf-8"
    };

    function fail(message) {
        throw new Error(message);
    }

    function mbText(bytes) {
        return ((bytes || 0) / (1024 * 1024)).toFixed(1) + " MB";
    }

    var utf8Encoder = new TextEncoder();
    var utf8Decoder = new TextDecoder("utf-8");

    function mimeFor(path) {
        var clean = String(path || "").split(/[?#]/)[0];
        var base = clean.slice(clean.lastIndexOf("/") + 1);
        var dot = base.lastIndexOf(".");
        var ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
        return MIME_TYPES[ext] || "application/octet-stream";
    }

    /* Sandbox (opaque origin) içinde localStorage/sessionStorage erişimi hata verir.
       Bellekte çalışan küçük bir taklit, oyunların açılmasını sağlar. */
    var STORAGE_SHIM = "<script>(function(){try{window.localStorage.getItem('x');return;}catch(e){}" +
        "var m={};var f={getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;}," +
        "setItem:function(k,v){m[k]=String(v);},removeItem:function(k){delete m[k];},clear:function(){m={};}," +
        "key:function(i){var ks=Object.keys(m);return ks[i]||null;},get length(){return Object.keys(m).length;}};" +
        "try{Object.defineProperty(window,'localStorage',{value:f,configurable:true});}catch(e2){}" +
        "try{Object.defineProperty(window,'sessionStorage',{value:f,configurable:true});}catch(e3){}})();<\/script>";

    function withStorageShim(html) {
        if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, function (m) { return m + STORAGE_SHIM; });
        if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, function (m) { return m + STORAGE_SHIM; });
        return STORAGE_SHIM + html;
    }

    function swfMagicOk(bytes) {
        if (!bytes || bytes.length < 3) return false;
        var magic = String.fromCharCode(bytes[0], bytes[1], bytes[2]);
        return magic === "FWS" || magic === "CWS" || magic === "ZWS";
    }

    function u16(b, o) {
        return b[o] | (b[o + 1] << 8);
    }

    function u32(b, o) {
        return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
    }

    function findEocd(bytes) {
        var len = bytes.length;
        var min = Math.max(0, len - 22 - 65535);
        for (var i = len - 22; i >= min; i--) {
            if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
                if (i + 22 + u16(bytes, i + 20) === len) return i;
            }
        }
        return -1;
    }

    function normalizeZipPath(raw) {
        var name = String(raw || "").replace(/\\/g, "/");
        if (!name || name.indexOf("\0") !== -1) fail("ZIP içinde geçersiz dosya adı var.");
        if (name.charAt(0) === "/" || /^[a-zA-Z]:/.test(name)) fail("ZIP içinde geçersiz dosya yolu var.");
        var parts = name.split("/");
        var clean = [];
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i];
            if (!part || part === ".") continue;
            if (part === "..") fail("ZIP içinde geçersiz dosya yolu var (../).");
            clean.push(part);
        }
        return clean.join("/");
    }

    function isJunkEntry(path) {
        var lower = path.toLowerCase();
        return lower.indexOf("__macosx/") === 0 ||
            /(^|\/)\.ds_store$/.test(lower) ||
            /(^|\/)thumbs\.db$/.test(lower) ||
            /(^|\/)desktop\.ini$/.test(lower);
    }

    function extensionOf(path) {
        var base = String(path).slice(String(path).lastIndexOf("/") + 1);
        var dot = base.lastIndexOf(".");
        return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    }

    function inflateRaw(data, maxBytes) {
        if (typeof DecompressionStream !== "function") {
            return Promise.reject(new Error("Tarayıcın sıkıştırılmış ZIP dosyalarını açamıyor. Güncel Chrome, Edge veya Firefox dene."));
        }
        var stream;
        try {
            stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        } catch (e) {
            return Promise.reject(new Error("Bu tarayıcı ZIP sıkıştırmasını açamıyor (deflate-raw desteklenmiyor)."));
        }
        if (!(maxBytes >= 0)) maxBytes = MAX_UNCOMPRESSED_BYTES;
        return new Promise(function (resolve, reject) {
            var reader;
            try { reader = stream.getReader(); } catch (e) { reject(new Error("ZIP dosyası bozuk veya sıkıştırması açılamadı.")); return; }
            var chunks = [], total = 0, settled = false;

            function finish(err, value) {
                if (settled) return;
                settled = true;
                if (err) reject(err);
                else resolve(value);
            }

            function pump() {
                reader.read().then(function (r) {
                    if (settled) return;
                    if (r.done) {
                        try {
                            var out = new Uint8Array(total), pos = 0;
                            for (var i = 0; i < chunks.length; i++) {
                                out.set(chunks[i], pos);
                                pos += chunks[i].length;
                            }
                            finish(null, out);
                        } catch (e) { finish(new Error("ZIP açıldığında çok büyük.")); }
                        return;
                    }
                    var chunk = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value || 0);
                    total += chunk.length;
                    if (total > maxBytes) {
                        try { reader.cancel().catch(function () {}); } catch (e) {}
                        finish(new Error("ZIP açıldığında çok büyük. En fazla " + (MAX_UNCOMPRESSED_BYTES / 1024 / 1024) + " MB açılmış boyut kabul edilir."));
                        return;
                    }
                    if (chunk.length) chunks.push(chunk);
                    pump();
                }, function () {
                    finish(new Error("ZIP dosyası bozuk veya sıkıştırması açılamadı."));
                });
            }

            try { pump(); } catch (e) { finish(new Error("ZIP dosyası bozuk veya sıkıştırması açılamadı.")); }
        });
    }

    function scanZipDirectory(bytes) {
        if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
        if (!bytes.length) fail("ZIP dosyası boş.");
        if (bytes.length > MAX_ZIP_BYTES) {
            fail("ZIP çok büyük (" + mbText(bytes.length) + "). En fazla " + (MAX_ZIP_BYTES / 1024 / 1024) + " MB ZIP yüklenebilir.");
        }
        var sigOk = (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
            (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x05 && bytes[3] === 0x06);
        if (!sigOk) fail("geçerli bir ZIP dosyası değil");

        var eocd = findEocd(bytes);
        if (eocd < 0) fail("ZIP dosyası bozuk (dizin sonu bulunamadı).");
        var diskNo = u16(bytes, eocd + 4);
        var cdDisk = u16(bytes, eocd + 6);
        var entriesOnDisk = u16(bytes, eocd + 8);
        var totalEntries = u16(bytes, eocd + 10);
        var cdSize = u32(bytes, eocd + 12);
        var cdOffset = u32(bytes, eocd + 16);
        if (diskNo !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) fail("Çok parçalı ZIP dosyaları desteklenmiyor.");
        if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail("ZIP64 (çok büyük) dosyalar desteklenmiyor.");
        if (totalEntries === 0) fail("ZIP boş görünüyor.");
        if (cdOffset > bytes.length || cdOffset + cdSize > bytes.length) fail("ZIP dosyası bozuk (dizin konumu hatalı).");

        var entries = [];
        var seen = {};
        var p = cdOffset;
        var fileCount = 0;
        var totalUncompressed = 0;

        for (var i = 0; i < totalEntries; i++) {
            if (p + 46 > bytes.length || u32(bytes, p) !== 0x02014b50) fail("ZIP dosyası bozuk (merkezi dizin hatalı).");
            var flags = u16(bytes, p + 8);
            var method = u16(bytes, p + 10);
            var compSize = u32(bytes, p + 20);
            var uncompSize = u32(bytes, p + 24);
            var nameLen = u16(bytes, p + 28);
            var extraLen = u16(bytes, p + 30);
            var commentLen = u16(bytes, p + 32);
            var externalAttrs = u32(bytes, p + 38);
            var localOffset = u32(bytes, p + 42);
            if (p + 46 + nameLen + extraLen + commentLen > bytes.length) fail("ZIP dosyası bozuk (dosya adı okunamadı).");
            if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) fail("ZIP64 (çok büyük) dosyalar desteklenmiyor.");
            if (flags & 0x1) fail("Şifreli ZIP dosyaları desteklenmiyor.");
            if (((externalAttrs >>> 16) & 0xf000) === 0xa000) fail("ZIP içindeki sembolik bağlantılar desteklenmiyor.");

            var rawName = utf8Decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
            p += 46 + nameLen + extraLen + commentLen;

            var isDir = /\/$/.test(rawName) || /\\$/.test(rawName) || ((externalAttrs & 0x10) !== 0 && compSize === 0);
            if (isDir) continue;

            var clean = normalizeZipPath(rawName);
            if (!clean) fail("ZIP içinde geçersiz dosya adı var.");
            if (isJunkEntry(clean)) continue;

            var ext = extensionOf(clean);
            if (BLOCKED_EXTENSIONS[ext]) {
                fail("ZIP içinde çalıştırılabilir dosya var (" + clean + "). .exe/.bat/.dll gibi dosyalar tarayıcıda çalıştırılamaz; bu yüzden reddedildi.");
            }

            var key = clean.toLowerCase();
            if (seen[key]) fail("ZIP içinde aynı dosya adı birden fazla var: " + clean);
            seen[key] = 1;

            fileCount++;
            if (fileCount > MAX_FILES) fail("ZIP içinde çok fazla dosya var (en fazla " + MAX_FILES + ").");
            if (uncompSize > MAX_UNCOMPRESSED_BYTES) fail("ZIP açıldığında çok büyük (" + mbText(uncompSize) + "). En fazla " + (MAX_UNCOMPRESSED_BYTES / 1024 / 1024) + " MB açılmış boyut kabul edilir.");
            totalUncompressed += uncompSize;
            if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) fail("ZIP açıldığında çok büyük. En fazla " + (MAX_UNCOMPRESSED_BYTES / 1024 / 1024) + " MB açılmış boyut kabul edilir.");

            entries.push({
                name: clean,
                method: method,
                flags: flags,
                compSize: compSize,
                uncompSize: uncompSize,
                localOffset: localOffset
            });
        }

        if (p > eocd) fail("ZIP dosyası bozuk (dizin boyutu hatalı).");
        if (!entries.length) fail("ZIP boş görünüyor.");

        // ZIP tek bir üst klasöre sarılmışsa (ör. Oyunum/index.html) o klasörü kaldır.
        var allNested = entries.every(function (e) { return e.name.indexOf("/") !== -1; });
        if (allNested) {
            var top = entries[0].name.slice(0, entries[0].name.indexOf("/"));
            var prefix = top + "/";
            var everySame = entries.every(function (e) { return e.name.indexOf(prefix) === 0; });
            if (everySame) {
                var strippedSeen = {};
                entries = entries.map(function (e) {
                    var name = e.name.slice(prefix.length);
                    var k = name.toLowerCase();
                    if (strippedSeen[k]) fail("ZIP içinde aynı dosya adı birden fazla var: " + name);
                    strippedSeen[k] = 1;
                    return Object.assign({}, e, { name: name });
                });
            }
        }

        return { entries: entries, totalUncompressed: totalUncompressed };
    }

    function readZipEntryData(bytes, entry, maxBytes) {
        var off = entry.localOffset;
        if (off + 30 > bytes.length || u32(bytes, off) !== 0x04034b50) {
            return Promise.reject(new Error("ZIP dosyası bozuk (yerel başlık hatalı)."));
        }
        var nameLen = u16(bytes, off + 26);
        var extraLen = u16(bytes, off + 28);
        var start = off + 30 + nameLen + extraLen;
        var end = start + entry.compSize;
        if (start < 0 || end > bytes.length) return Promise.reject(new Error("ZIP dosyası bozuk (dosya verisi eksik)."));
        var raw = bytes.subarray(start, end);
        var out;
        if (entry.method === 0) {
            out = Promise.resolve(raw.slice());
        } else if (entry.method === 8) {
            out = inflateRaw(raw, maxBytes);
        } else {
            return Promise.reject(new Error("ZIP sıkıştırma yöntemi desteklenmiyor (" + entry.name + ")."));
        }
        return out.then(function (data) {
            if (data.length !== entry.uncompSize) fail("ZIP dosyası bozuk (boyut uyuşmuyor: " + entry.name + ").");
            return data;
        });
    }

    function analyzeZipPackage(input) {
        var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        var scanned;
        try {
            scanned = scanZipDirectory(bytes);
        } catch (e) {
            return Promise.reject(e);
        }
        var files = [];
        var total = 0;
        var chain = Promise.resolve();

        scanned.entries.forEach(function (entry) {
            chain = chain.then(function () {
                return readZipEntryData(bytes, entry, MAX_UNCOMPRESSED_BYTES - total).then(function (data) {
                    total += data.length;
                    if (total > MAX_UNCOMPRESSED_BYTES) fail("ZIP açıldığında çok büyük. En fazla " + (MAX_UNCOMPRESSED_BYTES / 1024 / 1024) + " MB açılmış boyut kabul edilir.");
                    files.push({ path: entry.name, type: mimeFor(entry.name), data: data });
                });
            });
        });

        return chain.then(function () {
            var byLower = {};
            files.forEach(function (f) { byLower[f.path.toLowerCase()] = f; });

            var html = byLower["index.html"] || byLower["index.htm"];
            var kind, entryPath;
            if (html) {
                var htmlText = utf8Decoder.decode(html.data);
                if (!/<[a-z!]/i.test(htmlText)) fail("ZIP içindeki index.html boş veya geçerli bir HTML değil.");
                html.type = "text/html; charset=utf-8";
                kind = "html";
                entryPath = html.path;
            } else {
                var swfs = files.filter(function (f) { return /\.swf$/i.test(f.path); });
                var candidate = byLower["game.swf"];
                if (!candidate) {
                    var rootSwfs = swfs.filter(function (f) { return f.path.indexOf("/") === -1; });
                    if (rootSwfs.length) {
                        rootSwfs.sort(function (a, b) { return a.path.localeCompare(b.path); });
                        candidate = rootSwfs[0];
                    } else if (swfs.length === 1) {
                        candidate = swfs[0];
                    }
                }
                if (!candidate) {
                    fail("ZIP içinde kökte index.html veya oynatılabilir bir .swf bulunamadı. HTML5 oyunu için index.html, Flash için game.swf + yanındaki dosyaları ZIP'e koy.");
                }
                if (!swfMagicOk(candidate.data)) fail("ZIP içindeki .swf dosyası geçerli bir Flash dosyası değil.");
                kind = "flash";
                entryPath = candidate.path;
            }

            return {
                kind: kind,
                entry: entryPath,
                files: files,
                totalUncompressed: total,
                zipSize: bytes.length
            };
        });
    }

    function bytesToBase64(bytes) {
        var binary = "";
        var step = 0x8000;
        for (var i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step)));
        }
        return btoa(binary);
    }

    /* Her parça 3 MiB'ın katı ham veri olduğu için base64 parçaları bağımsız çözülebilir. */
    function bytesToBase64Chunks(bytes, chunkBytes) {
        bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        var step = chunkBytes || CHUNK_BYTES;
        step = Math.max(3, step - (step % 3));
        var chunks = [];
        for (var off = 0; off < bytes.length; off += step) {
            chunks.push(bytesToBase64(bytes.subarray(off, Math.min(bytes.length, off + step))));
        }
        return chunks;
    }

    function decodeFilesRecord(files) {
        if (!files || typeof files !== "object") fail("Oyun paketi eksik veya bozuk.");
        var keys = Object.keys(files).filter(function (k) { return /^\d+$/.test(k); }).sort(function (a, b) { return Number(a) - Number(b); });
        if (!keys.length) fail("Oyun paketi eksik veya bozuk.");
        var parts = [];
        var total = 0;
        for (var i = 0; i < keys.length; i++) {
            var chunk = files[keys[i]];
            if (typeof chunk !== "string" || !chunk || chunk.length > MAX_CHUNK_CHARS || chunk.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(chunk)) {
                fail("Oyun paketi bozuk (geçersiz parça).");
            }
            var binary;
            try { binary = atob(chunk); } catch (e) { fail("Oyun paketi bozuk (base64 çözülemedi)."); }
            total += binary.length;
            if (total > MAX_ZIP_BYTES) fail("Oyun paketi izin verilen boyutu aşıyor.");
            var part = new Uint8Array(binary.length);
            for (var j = 0; j < binary.length; j++) part[j] = binary.charCodeAt(j);
            parts.push(part);
        }
        var out = new Uint8Array(total);
        var pos = 0;
        for (var k = 0; k < parts.length; k++) {
            out.set(parts[k], pos);
            pos += parts[k].length;
        }
        return out;
    }

    function unpackFiles(files) {
        var bytes;
        try {
            bytes = decodeFilesRecord(files);
        } catch (e) {
            return Promise.reject(e);
        }
        return analyzeZipPackage(bytes);
    }

    global.OyunhanePlayer = {
        MAX_ZIP_BYTES: MAX_ZIP_BYTES,
        MAX_UNCOMPRESSED_BYTES: MAX_UNCOMPRESSED_BYTES,
        MAX_FILES: MAX_FILES,
        CHUNK_BYTES: CHUNK_BYTES,
        GAME_ID_RE: GAME_ID_RE,
        HOST_PAGE: "player/host.html",
        mimeFor: mimeFor,
        withStorageShim: withStorageShim,
        analyzeZipPackage: analyzeZipPackage,
        unpackFiles: unpackFiles,
        bytesToBase64Chunks: bytesToBase64Chunks,
        decodeFilesRecord: decodeFilesRecord
    };
})(window);
