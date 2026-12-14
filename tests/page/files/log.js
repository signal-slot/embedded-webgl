// Writes its own query into the log of the page: <script src="log.js?name">.
log.push(decodeURIComponent(new URL(document.currentScript.src).search.slice(1)));
