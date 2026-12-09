const cacheName = "layercad-workspace-98";
const framework = "./engine/_framework/";
const assets = [
    "./index.html","./style.css","./layercad.ico","./manifest.webmanifest","./offline-register.js",
    "./viewer.js","./glb.js","./sketch.js","./mesh-edit.js","./boolean.mjs","./vendor/manifold/manifold.js","./vendor/manifold/manifold.wasm",
    "./engine/engine.js",...[
        "LayerCAD.Browser.wasm","LayerCAD.Portable.wasm","LibTessDotNet.Double.wasm",
        "System.Collections.Concurrent.wasm","System.Collections.wasm","System.Linq.Expressions.wasm","System.Linq.wasm",
        "System.Memory.wasm","System.Private.CoreLib.wasm","System.Runtime.InteropServices.JavaScript.wasm",
        "System.Text.Encodings.Web.wasm","System.Text.Json.wasm","blazor.boot.json",
        "dotnet.js","dotnet.native.js","dotnet.native.wasm","dotnet.runtime.js",
        "icudt_CJK.dat","icudt_EFIGS.dat","icudt_no_CJK.dat","supportFiles/0_runtimeconfig.bin"
    ].map(file => framework+file)
];

self.addEventListener("install",event => {
    event.waitUntil(caches.open(cacheName).then(cache =>
        cache.addAll(assets.map(url => new Request(url,{ cache:"reload" })))));
});
self.addEventListener("activate",event => {
    event.waitUntil(caches.keys().then(keys => Promise.all(keys
        .filter(key => key.startsWith("layercad-workspace-") && key !== cacheName).map(key => caches.delete(key))))
        .then(() => self.clients.claim()));
});
self.addEventListener("fetch",event => {
    const request = event.request;
    if (request.method !== "GET" || !request.url.startsWith(self.registration.scope)) return;
    event.respondWith(fetch(request).catch(async error => {
        const cache = await caches.open(cacheName);
        const saved = await cache.match(request.mode === "navigate" ? "./index.html" : request,{ ignoreSearch:true });
        if (saved) return saved;
        throw error;
    }));
});
