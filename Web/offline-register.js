if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./offline.js").catch(error => {
        console.warn("LayerCAD could not enable offline startup.",error);
    });
}
