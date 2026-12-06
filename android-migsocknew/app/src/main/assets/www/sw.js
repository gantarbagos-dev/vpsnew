/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-afac4cd2'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "a0dc95617f104a0ff1904a677ae24f44"
  }, {
    "url": "pwa-512x512.png",
    "revision": "33be4a0191da46abf30c08b8e6d367e6"
  }, {
    "url": "pwa-192x192.png",
    "revision": "05765bc12563b59423af9dd93ee6a14a"
  }, {
    "url": "index.html",
    "revision": "9119ef76f1d4e736c7d22af23cd8ba03"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "1753c6c1ccb6825a85fd904c1c58fe53"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/index-NcJIlVEc.js",
    "revision": null
  }, {
    "url": "assets/index-CkerjbJ3.css",
    "revision": null
  }, {
    "url": "assets/aistudio/logo_e4115f8f.webp",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "1753c6c1ccb6825a85fd904c1c58fe53"
  }, {
    "url": "pwa-192x192.png",
    "revision": "05765bc12563b59423af9dd93ee6a14a"
  }, {
    "url": "pwa-512x512.png",
    "revision": "33be4a0191da46abf30c08b8e6d367e6"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "a0dc95617f104a0ff1904a677ae24f44"
  }, {
    "url": "assets/aistudio/logo_e4115f8f.webp",
    "revision": "2a3ad8db44665bf1b23722aab71c2c6c"
  }, {
    "url": "manifest.webmanifest",
    "revision": "275732759f86836de1f34ba8622c3453"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//, /^\/mig33-relay/, /\.zip$/i, /\.apk$/i]
  }));
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
